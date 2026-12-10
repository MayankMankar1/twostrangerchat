// End-to-end test. Starts two copies of the server on one Redis, the way
// Vercel runs several function instances, and checks the chat rules and the
// security fixes. Needs Redis (REDIS_URL, default redis://127.0.0.1:6379/9).
//
//   npm test

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import Redis from "ioredis";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const REDIS_URL = process.env.TEST_REDIS_URL || "redis://127.0.0.1:6379/9";
const PREFIX = "lgtest:";
const ADMIN = "test-admin-token";
const PORTS = [3101, 3102];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
function check(ok, label) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) failed++;
}

async function clearKeys(r) {
  const keys = await r.keys(PREFIX + "*");
  if (keys.length) await r.del(...keys);
}

function startServer(port) {
  const child = spawn(process.execPath, ["dev-server.js"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      REDIS_URL,
      KEY_PREFIX: PREFIX,
      TRUST_PROXY: "1", // lets the test pretend to be different IPs
      MAX_CONN_PER_IP: "4",
      ADMIN_TOKEN: ADMIN,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => process.stderr.write(`[server ${port}] ${d}`));
  return new Promise((resolve) => child.stdout.on("data", (d) => d.toString().includes("running") && resolve(child)));
}

// A fake visitor.
function client(name, { port = PORTS[0], ip = "10.0.0.1", origin } = {}) {
  const inbox = [];
  const waiters = [];
  const c = { name, ip, port, sid: null, closeCode: null };
  c.open = (p = port) =>
    new Promise((resolve, reject) => {
      c.port = p;
      const ws = new WebSocket(`ws://localhost:${p}/api/ws`, {
        origin: origin === undefined ? `http://localhost:${p}` : origin || undefined,
        headers: { "x-forwarded-for": ip },
      });
      c.ws = ws;
      ws.on("message", (raw) => {
        const m = JSON.parse(raw);
        if (m.type === "online") return;
        if (m.type === "hello" && !c.sid) c.sid = m.sid;
        const i = waiters.findIndex((w) => w.type === m.type);
        if (i >= 0) waiters.splice(i, 1)[0].resolve(m);
        else inbox.push(m);
      });
      ws.on("close", (code) => (c.closeCode = code));
      ws.on("unexpected-response", (req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      ws.on("error", reject);
      ws.on("open", () => resolve(c));
    });
  c.send = (o) => c.ws.send(JSON.stringify(o));
  c.next = (type, ms = 6000) => {
    const i = inbox.findIndex((m) => m.type === type);
    if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = { type, resolve };
      waiters.push(w);
      setTimeout(() => {
        const j = waiters.indexOf(w);
        if (j >= 0) waiters.splice(j, 1);
        reject(new Error(`${name}: no "${type}" within ${ms}ms`));
      }, ms);
    });
  };
  c.none = async (type, ms) => {
    try {
      await c.next(type, ms);
      return false;
    } catch {
      return true;
    }
  };
  c.ready = async () => {
    await c.open();
    await c.next("hello");
    c.send({ type: "verify", agreed: true, token: "XXXX.DUMMY.TOKEN.XXXX" });
    await c.next("verified", 10000);
    return c;
  };
  c.leave = () => {
    c.send({ type: "bye" });
    c.ws.close(1000);
  };
  return c;
}

async function pair(a, b) {
  a.send({ type: "find" });
  await sleep(150);
  b.send({ type: "find" });
  return Promise.all([a.next("matched"), b.next("matched")]);
}

async function main() {
  const r = new Redis(REDIS_URL);
  await clearKeys(r);
  const servers = await Promise.all(PORTS.map(startServer));

  try {
    // --- Origin check ---
    let err = await client("evil", { origin: "http://evil.example" }).open().catch((e) => e.message);
    check(err === "HTTP 403", "connection from another website is refused (403)");
    err = await client("script", { origin: null }).open().catch((e) => e.message);
    check(err === "HTTP 403", "connection with no Origin header is refused (403)");

    // --- Security headers ---
    const res = await fetch(`http://localhost:${PORTS[0]}/`);
    const csp = res.headers.get("content-security-policy") || "";
    check(
      csp.includes("frame-ancestors 'none'") && res.headers.get("x-frame-options") === "DENY" &&
        res.headers.get("referrer-policy") === "no-referrer",
      "page is served with CSP, X-Frame-Options and Referrer-Policy",
    );
    const terms = await fetch(`http://localhost:${PORTS[0]}/terms`);
    check(terms.status === 200, "/terms and clean URLs work");

    // --- Verification gate ---
    const g = client("gate", { ip: "10.0.0.9" });
    await g.open();
    await g.next("hello");
    g.send({ type: "find" });
    check(!!(await g.next("need_verify")), "find before the human check is refused");
    g.send({ type: "verify", token: "XXXX.DUMMY.TOKEN.XXXX" });
    check(!!(await g.next("error")), "verify without the 18+ agreement is refused");
    g.leave();

    // --- Matching across two server instances ---
    const a = await client("A", { port: PORTS[0], ip: "10.0.0.1" }).ready();
    const b = await client("B", { port: PORTS[1], ip: "10.0.0.2" }).ready();
    const [ma] = await pair(a, b);
    check(ma.lockRemainingMs > 14000 && ma.minStayMs === 15000, "A (server 1) and B (server 2) matched with a 15s lock");

    a.send({ type: "msg", text: "hello <img src=x onerror=alert(1)>" });
    const got = await b.next("msg");
    check(got.text === "hello <img src=x onerror=alert(1)>", "message crosses instances as plain text");

    a.send({ type: "skip" });
    const denied = await a.next("skip_denied");
    check(denied.remainingMs > 13000, `early skip refused (${denied.remainingMs}ms left)`);

    // --- Dropped connection and resume on the other instance ---
    a.ws.terminate(); // like Vercel closing at the time limit
    await sleep(300);
    b.send({ type: "msg", text: "are you still there?" });
    const a2 = client("A2", { port: PORTS[1], ip: "10.0.0.1" });
    await a2.open();
    await a2.next("hello");
    a2.send({ type: "resume", sid: a.sid });
    const resumed = await a2.next("resumed");
    check(resumed.state === "chatting" && resumed.lockRemainingMs > 0, "after a drop, A reconnects to server 2 and the chat resumes");
    const missed = await a2.next("msg");
    check(missed.text === "are you still there?", "message sent during the drop is delivered after resume");

    // --- Rate limit ---
    for (let i = 0; i < 9; i++) a2.send({ type: "msg", text: `spam ${i}` });
    const slow = await a2.next("error");
    check(slow.message.includes("Slow down"), "message flood gets \"Slow down\"");

    // --- Skip after the lock ---
    await sleep(Math.max(0, resumed.lockRemainingMs) + 300);
    a2.send({ type: "skip" });
    const [ea, eb] = await Promise.all([a2.next("ended"), b.next("ended")]);
    check(ea.reason === "you_skipped" && eb.reason === "skipped", "skip allowed after 15s; both told");
    a2.leave();
    b.leave();
    await sleep(300);

    // --- Report ends the chat during the lock, and is recorded ---
    const c = await client("C", { port: PORTS[0], ip: "10.0.0.3" }).ready();
    const t = await client("T", { port: PORTS[1], ip: "10.0.0.66" }).ready();
    await pair(t, c);
    t.send({ type: "msg", text: "rude message" });
    await c.next("msg");
    c.send({ type: "report", reason: "harassment" });
    const [rep, tEnd] = await Promise.all([c.next("reported"), t.next("ended")]);
    check(!!rep && tEnd.reason === "left", "report during the lock ends the chat at once");

    const noAuth = await fetch(`http://localhost:${PORTS[0]}/api/reports`);
    check(noAuth.status === 401, "reports endpoint refuses requests without the admin token");
    const list = await (
      await fetch(`http://localhost:${PORTS[0]}/api/reports`, { headers: { authorization: `Bearer ${ADMIN}` } })
    ).json();
    const first = list.reports[0];
    check(
      first?.reason === "harassment" && first.messages.includes("rude message") && /^[0-9a-f]{32}$/.test(first.reportedIp),
      "report saved with reason, the reported messages and a hashed IP (no raw IP)",
    );
    c.leave();

    // --- Three reports from different people ban the reported network ---
    for (const n of [4, 5]) {
      const rr = await client(`R${n}`, { port: PORTS[n % 2], ip: `10.0.0.${n}` }).ready();
      t.send({ type: "find" });
      await sleep(150);
      rr.send({ type: "find" });
      await Promise.all([t.next("matched"), rr.next("matched")]);
      rr.send({ type: "report", reason: "spam" });
      await rr.next("reported");
      rr.leave();
      if (n === 4) await t.next("ended");
    }
    const kicked = await t.next("fatal");
    await sleep(300);
    check(kicked.message.includes("blocked") && t.closeCode === 4010, "third report from a different person bans the reported user");
    const again = client("T-again", { ip: "10.0.0.66" });
    await again.open();
    const refused = await again.next("fatal");
    check(refused.message.includes("blocked"), "banned network can't reconnect");

    // --- Per-IP connection limit (4 in this test) ---
    const crowd = [];
    for (let i = 0; i < 4; i++) {
      const x = client(`N${i}`, { ip: "10.0.0.77" });
      await x.open();
      await x.next("hello");
      crowd.push(x);
    }
    const fifth = client("N5", { ip: "10.0.0.77" });
    await fifth.open();
    const tooMany = await fifth.next("fatal");
    check(tooMany.message.includes("Too many connections"), "5th connection from one IP is refused");
    crowd.forEach((x) => x.leave());
    await sleep(300);

    // --- Links are never delivered; repeated attempts block the sender ---
    const l1 = await client("L1", { port: PORTS[0], ip: "10.0.0.20" }).ready();
    const l2 = await client("L2", { port: PORTS[1], ip: "10.0.0.21" }).ready();
    await pair(l1, l2);
    l1.send({ type: "msg", text: "free stuff at example dot com" });
    const linkErr = await l1.next("error");
    check(linkErr.message.includes("Links aren't allowed") && (await l2.none("msg", 1000)), "message with a link is refused and not delivered");
    l1.send({ type: "msg", text: "t.me/spam" });
    await l1.next("error");
    l1.send({ type: "msg", text: "https://spam.example" });
    const linkBan = await l1.next("fatal");
    const l2End = await l2.next("ended");
    check(linkBan.message.includes("1 hour") && l2End.reason === "left", "3rd link attempt blocks the sender for 1 hour and ends the chat");
    const l1Again = client("L1-again", { ip: "10.0.0.20" });
    await l1Again.open();
    check((await l1Again.next("fatal")).message.includes("sending links"), "link-blocked network can't reconnect");
    l2.leave();
    await sleep(300);

    // --- Stranger's connection drops and never comes back ---
    const p = await client("P", { port: PORTS[0], ip: "10.0.0.10" }).ready();
    const q = await client("Q", { port: PORTS[1], ip: "10.0.0.11" }).ready();
    await pair(p, q);
    q.ws.terminate(); // no goodbye, no reconnect
    const started = Date.now();
    const gone = await p.next("ended", 40000);
    const secs = Math.round((Date.now() - started) / 1000);
    check(gone.reason === "left" && secs <= 30, `partner who vanished is detected as gone (${secs}s)`);
    p.leave();
  } catch (e) {
    console.error("FAIL ", e.message);
    failed++;
  } finally {
    servers.forEach((s) => s.kill());
    await clearKeys(r);
    r.disconnect();
  }
  console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
  process.exit(failed ? 1 : 0);
}

main();
