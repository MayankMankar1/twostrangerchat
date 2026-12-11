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
const PORTS = [3101, 3102, 3103, 3104];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
function check(ok, label) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) failed++;
}

// Everything the test's Redis holds, as text, to check nothing personal is kept.
async function dumpRedis(r) {
  const keys = await r.keys(PREFIX + "*");
  let text = "";
  for (const k of keys) {
    const type = await r.type(k);
    if (type === "string") text += await r.get(k);
    else if (type === "list") text += (await r.lrange(k, 0, -1)).join(" ");
    else if (type === "set") text += (await r.smembers(k)).join(" ");
    else if (type === "hash") text += JSON.stringify(await r.hgetall(k));
    else if (type === "zset") text += (await r.zrange(k, 0, -1)).join(" ");
    text += " ";
  }
  return { keys, text };
}

async function clearKeys(r) {
  const keys = await r.keys(PREFIX + "*");
  if (keys.length) await r.del(...keys);
}

function startServer(port, extraEnv = {}) {
  const child = spawn(process.execPath, ["dev-server.js"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      REDIS_URL,
      KEY_PREFIX: PREFIX,
      ...extraEnv,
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
  const servers = await Promise.all(PORTS.slice(0, 2).map((p) => startServer(p, { STATS_TOKEN: "test-stats" })));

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

    // --- Nothing about people is stored ---
    const n1 = await client("N1", { port: PORTS[0], ip: "10.0.0.31" }).ready();
    const n2 = await client("N2", { port: PORTS[1], ip: "10.0.0.32" }).ready();
    await pair(n1, n2);
    n1.send({ type: "msg", text: "secret-words-123" });
    await n2.next("msg");
    await sleep(300);
    const dump = await dumpRedis(r);
    const allowedKeys = /^lgtest:(queue|queued|partner|matched|last|alive|verified|owner|janitor|mb:[0-9a-f-]+|n:[0-9a-f-]+)$/;
    const odd = dump.keys.filter((k) => !allowedKeys.test(k));
    check(odd.length === 0, `Redis holds only matching state${odd.length ? " (unexpected: " + odd.join(", ") + ")" : ""}`);
    check(!dump.text.includes("secret-words-123") && !dump.text.includes("are you still there"), "delivered messages are not kept in Redis");
    check(!/10\.0\.0\.\d+/.test(dump.text), "no IP address is stored");
    n1.send({ type: "report", reason: "spam" });
    check(await n1.none("reported", 800), "there is no report feature");
    n1.leave();
    await sleep(500);
    check(!(await r.hexists(PREFIX + "partner", n2.sid)) && !(await r.zscore(PREFIX + "alive", n1.sid)), "leaving clears the session from Redis");
    n2.leave();
    await sleep(300);

    // --- Links are never delivered; repeated attempts close the connection ---
    const l1 = await client("L1", { port: PORTS[0], ip: "10.0.0.20" }).ready();
    const l2 = await client("L2", { port: PORTS[1], ip: "10.0.0.21" }).ready();
    await pair(l1, l2);
    l1.send({ type: "msg", text: "free stuff at example dot com" });
    const linkErr = await l1.next("error");
    check(linkErr.message.includes("Links aren't allowed") && (await l2.none("msg", 1000)), "message with a link is refused and not delivered");
    l1.send({ type: "msg", text: "t.me/spam" });
    await l1.next("error");
    l1.send({ type: "msg", text: "https://spam.example" });
    const linkClose = await l1.next("fatal");
    const l2End = await l2.next("ended");
    await sleep(200);
    check(linkClose.message.includes("Links") && l1.closeCode === 4009 && l2End.reason === "left", "3rd link attempt closes the sender's connection and ends the chat");
    const l1Again = client("L1-again", { ip: "10.0.0.20" });
    await l1Again.open();
    check(!!(await l1Again.next("hello")), "no ban is kept: the same person can start over");
    l1Again.leave();
    l2.leave();
    await sleep(300);

    // --- Setup check ---
    const h = await (await fetch(`http://localhost:${PORTS[0]}/api/health`)).json();
    check(h.ok === true && h.redis.connected === true, "/api/health reports Redis connected");

    // --- Private stats page ---
    const s1 = await client("S1", { port: PORTS[0], ip: "10.0.0.50" }).ready();
    const s2 = await client("S2", { port: PORTS[1], ip: "10.0.0.51" }).ready();
    await pair(s1, s2);
    const noTok = await fetch(`http://localhost:${PORTS[0]}/api/stats?token=wrong`);
    check(noTok.status === 401, "/api/stats refuses a wrong token");
    const st = await (await fetch(`http://localhost:${PORTS[1]}/api/stats?token=test-stats`)).json();
    check(st.online >= 2 && st.chats >= 1 && st.chatting >= 2, `/api/stats shows the real numbers (online ${st.online}, chats ${st.chats})`);
    s1.leave();
    s2.leave();

    // --- A Vercel deployment with no Redis says so clearly ---
    const bare = await startServer(PORTS[2], { VERCEL: "1", REDIS_URL: "" });
    servers.push(bare);
    const hb = await fetch(`http://localhost:${PORTS[2]}/api/health`);
    const hbody = await hb.json();
    check(hb.status === 503 && /No Redis is connected|No redis:\/\/ address found/.test(hbody.redis.problem), "/api/health explains when no Redis is connected");
    const nb = client("NoDB", { port: PORTS[2] });
    await nb.open(PORTS[2]);
    const nbFatal = await nb.next("fatal");
    check(nbFatal.message.includes("database isn't connected"), "visitors see \"database isn't connected\" instead of \"server busy\"");

    // --- On Vercel without Turnstile keys the bot check is simply off ---
    const nokeys = await startServer(PORTS[3], { VERCEL: "1" });
    servers.push(nokeys);
    const nk = client("NoKeys", { port: PORTS[3] });
    await nk.open(PORTS[3]);
    const nkHello = await nk.next("hello");
    nk.send({ type: "verify", agreed: true });
    const nkOk = await nk.next("verified");
    check(nkHello.turnstileSiteKey === null && !!nkOk, "without Turnstile keys the bot check is off and chats can start");
    const nkHealth = await (await fetch(`http://localhost:${PORTS[3]}/api/health`)).json();
    check(nkHealth.ok === true && nkHealth.botCheck.on === false, "/api/health reports the bot check as off");
    const noStats = await fetch(`http://localhost:${PORTS[3]}/api/stats?token=anything`);
    check(noStats.status === 404, "/api/stats doesn't exist until STATS_TOKEN is set");
    nk.leave();

    // --- A clean close without "bye" (like Vercel's time limit) keeps the chat ---
    const v1 = await client("V1", { port: PORTS[0], ip: "10.0.0.40" }).ready();
    const v2 = await client("V2", { port: PORTS[1], ip: "10.0.0.41" }).ready();
    await pair(v1, v2);
    v1.ws.close(1001); // "going away", but no bye
    check(await v2.none("ended", 3000), "a close without \"bye\" doesn't end the chat");
    const v1b = client("V1b", { port: PORTS[1], ip: "10.0.0.40" });
    await v1b.open(PORTS[1]);
    await v1b.next("hello");
    v1b.send({ type: "resume", sid: v1.sid });
    const vr = await v1b.next("resumed");
    v2.send({ type: "msg", text: "still here" });
    check(vr.state === "chatting" && (await v1b.next("msg")).text === "still here", "the page reconnects and the chat carries on");
    v1b.leave();
    v2.leave();
    await sleep(300);

    // --- Stranger's connection drops and never comes back ---
    const p = await client("P", { port: PORTS[0], ip: "10.0.0.10" }).ready();
    const q = await client("Q", { port: PORTS[1], ip: "10.0.0.11" }).ready();
    await pair(p, q);
    q.ws.terminate(); // no goodbye, no reconnect
    const started = Date.now();
    await p.next("partner_away", 40000);
    const awaySecs = Math.round((Date.now() - started) / 1000);
    check(awaySecs <= 30, `partner is told "connection dropped" after ${awaySecs}s`);
    const gone = await p.next("ended", 90000);
    const secs = Math.round((Date.now() - started) / 1000);
    check(gone.reason === "left" && secs >= 50 && secs <= 85, `partner who vanished is ended after about a minute (${secs}s)`);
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
