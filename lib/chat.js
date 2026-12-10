// The chat server: one of these runs in every Vercel function instance
// (and once locally). Instances share everything through Redis.

import crypto from "node:crypto";
import { WebSocketServer } from "ws";
import { config, hashIp, ON_VERCEL } from "./config.js";
import * as store from "./store.js";
import { hasLink } from "../public/linkcheck.js";

const { K } = store;
const WS_PATH = "/api/ws";
const REPORT_REASONS = new Set(["spam", "harassment", "sexual", "underage", "other"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const instanceId = crypto.randomBytes(4).toString("hex");
let connSeq = 0;
const conns = new Map(); // sid -> connection held by this instance

const turnstileOn = () => !config.turnstileDisabled;

// ---------- small helpers ----------

function send(conn, obj) {
  if (conn.ws.readyState === conn.ws.OPEN) conn.ws.send(JSON.stringify(obj));
}

function banMessage(why) {
  return why === "links"
    ? "You've been blocked for 1 hour for sending links."
    : "You've been blocked for 24 hours after reports from other people.";
}

function fatal(conn, code, message) {
  send(conn, { type: "fatal", message });
  conn.ws.close(code, message.slice(0, 100));
}

function clientIp(req) {
  if (ON_VERCEL || process.env.TRUST_PROXY === "1") {
    const real = req.headers["x-real-ip"];
    if (real) return String(real).trim();
    const fwd = req.headers["x-forwarded-for"];
    if (fwd) return String(fwd).split(",")[0].trim();
  }
  return req.socket.remoteAddress || "unknown";
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return false; // browsers always send one; scripts often don't
  let o;
  try {
    o = new URL(origin);
  } catch {
    return false;
  }
  if (config.allowedOrigins.length) return config.allowedOrigins.includes(o.origin);
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "")
    .split(",")[0]
    .trim();
  return o.host === host;
}

// Simple sliding-window counter per connection.
function allow(conn, kind) {
  const [max, windowMs] = config.limits[kind];
  const now = Date.now();
  const list = (conn.rate[kind] ||= []);
  while (list.length && now - list[0] >= windowMs) list.shift();
  if (list.length >= max) return false;
  list.push(now);
  return true;
}

async function checkTurnstile(token, ip) {
  if (!config.turnstileSecretKey) return false;
  try {
    const body = new URLSearchParams({ secret: config.turnstileSecretKey, response: token, remoteip: ip });
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body,
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json();
    return data.success === true;
  } catch (e) {
    console.error("[turnstile]", e.message);
    return false;
  }
}

// ---------- sessions ----------

async function attach(conn, sid) {
  const previous = conns.get(sid);
  if (previous && previous !== conn) {
    previous.replaced = true;
    previous.ws.close(4000, "Opened elsewhere");
  }
  conn.sid = sid;
  conns.set(sid, conn);
  await store.subscriber().subscribe(K.notify(sid));
  await store
    .redis()
    .multi()
    .hset(K.owner, sid, conn.id)
    .hset(K.ipof, sid, conn.ipHash)
    .zadd(K.alive, Date.now(), sid)
    // Tell any older connection holding this session to let go.
    .publish(K.notify(sid), "owner:" + conn.id)
    .exec();
}

function detachLocal(conn) {
  if (conn.sid && conns.get(conn.sid) === conn) {
    conns.delete(conn.sid);
    store.subscriber().unsubscribe(K.notify(conn.sid)).catch(() => {});
  }
}

// Session ended for good: end its chat now and clear it from Redis.
async function endSession(sid) {
  const r = await store.endChat(sid, Date.now());
  if (r.status === "ended") await store.deliver(r.partner, { t: "ended", reason: "left", from: sid });
  await store.forget(sid);
}

// ---------- mailbox: events from other sessions ----------

let subscribed = false;
function listen() {
  if (subscribed) return;
  subscribed = true;
  const prefix = K.notify("");
  store.subscriber().on("message", (channel, payload) => {
    const conn = conns.get(channel.slice(prefix.length));
    if (!conn) return;
    if (payload.startsWith("owner:")) {
      if (payload.slice(6) !== conn.id) {
        conn.replaced = true;
        detachLocal(conn);
        conn.ws.close(4000, "Opened elsewhere");
      }
      return;
    }
    pump(conn);
  });
}

async function pump(conn) {
  if (conn.pumping) {
    conn.pumpAgain = true;
    return;
  }
  conn.pumping = true;
  try {
    do {
      conn.pumpAgain = false;
      const events = await store.drain(conn.sid);
      for (const ev of events) handleEvent(conn, ev);
    } while (conn.pumpAgain);
  } catch (e) {
    console.error("[pump]", e.message);
  } finally {
    conn.pumping = false;
  }
}

function handleEvent(conn, ev) {
  switch (ev.t) {
    case "matched":
      conn.state = "chatting";
      conn.partner = ev.partner;
      conn.matchedAt = ev.at;
      send(conn, {
        type: "matched",
        minStayMs: config.minStayMs,
        lockRemainingMs: Math.max(0, ev.at + config.minStayMs - Date.now()),
      });
      break;
    case "msg":
      if (ev.from === conn.partner) send(conn, { type: "msg", text: ev.text });
      break;
    case "typing":
      if (ev.from === conn.partner) send(conn, { type: "typing", on: ev.on });
      break;
    case "ended":
      if (ev.from === conn.partner) {
        conn.state = "ended";
        conn.partner = null;
        send(conn, { type: "ended", reason: ev.reason });
      }
      break;
    case "kick":
      fatal(conn, 4010, banMessage(ev.why));
      break;
  }
}

// ---------- client messages ----------

async function onMessage(conn, msg) {
  switch (msg.type) {
    case "verify":
      return verify(conn, msg);
    case "find":
      return find(conn);
    case "cancel":
      if (!allow(conn, "control")) return;
      await store.leaveQueue(conn.sid);
      if (conn.state === "searching") conn.state = "ended";
      return send(conn, { type: "idle" });
    case "msg":
      return chatMessage(conn, msg);
    case "typing":
      if (conn.state !== "chatting" || !allow(conn, "typing")) return;
      return store.deliver(conn.partner, { t: "typing", on: !!msg.on, from: conn.sid });
    case "skip":
      return skip(conn);
    case "report":
      return report(conn, msg);
    case "resume":
      return resume(conn, msg);
    case "bye":
      conn.leaving = true;
      return;
    case "ping": // keep-alive from the page; any message marks it alive
      return;
  }
}

async function verify(conn, msg) {
  if (!allow(conn, "control")) return;
  if (conn.verified) return send(conn, { type: "verified" });
  if (msg.agreed !== true) {
    return send(conn, { type: "error", message: "Please confirm you're 18 or older and agree to the Terms." });
  }
  if (turnstileOn()) {
    if (!config.turnstileSecretKey) {
      return fatal(conn, 4011, "The bot check isn't set up on this site yet.");
    }
    if (typeof msg.token !== "string" || msg.token.length > 4096 || !(await checkTurnstile(msg.token, conn.ip))) {
      return send(conn, { type: "verify_failed" });
    }
  }
  conn.verified = true;
  await store.redis().hset(K.verified, conn.sid, 1);
  send(conn, { type: "verified" });
}

async function find(conn) {
  if (!allow(conn, "control")) return send(conn, { type: "error", message: "Too many requests. Slow down a little." });
  if (!conn.verified) return send(conn, { type: "need_verify" });
  if (conn.state === "chatting") return;
  const r = store.redis();
  const why = await r.get(K.ban(conn.ipHash));
  if (why) return fatal(conn, 4010, banMessage(why));
  const minute = Math.floor(Date.now() / 60_000);
  const [[, finds]] = await r.multi().incr(K.ipFind(conn.ipHash, minute)).expire(K.ipFind(conn.ipHash, minute), 120).exec();
  if (finds > config.maxFindsPerIpPerMin) {
    return send(conn, { type: "error", message: "Too many new chats from your network. Wait a minute." });
  }
  conn.state = "searching";
  conn.partner = null;
  conn.announcedSearch = false;
  await tryMatch(conn);
}

async function tryMatch(conn) {
  const now = Date.now();
  await store.redis().zadd(K.alive, now, conn.sid);
  const m = await store.match(conn.sid, now);
  if (m.status === "matched") {
    await Promise.all([
      store.deliver(conn.sid, { t: "matched", partner: m.partner, at: now }),
      store.deliver(m.partner, { t: "matched", partner: conn.sid, at: now }),
    ]);
  } else if (m.status === "queued" && !conn.announcedSearch) {
    conn.announcedSearch = true;
    send(conn, { type: "searching" });
  }
}

async function chatMessage(conn, msg) {
  if (conn.state !== "chatting" || typeof msg.text !== "string") return;
  const text = msg.text.trim().slice(0, config.maxMsgLen);
  if (!text) return;
  if (!allow(conn, "msg")) return send(conn, { type: "error", message: "Slow down a little." });
  if (hasLink(text)) return linkStrike(conn); // never delivered
  const recent = K.recent(conn.sid);
  await Promise.all([
    store.deliver(conn.partner, { t: "msg", text, from: conn.sid }),
    store
      .redis()
      .multi()
      .lpush(recent, text)
      .ltrim(recent, 0, config.recentMsgsKept - 1)
      .expire(recent, config.recentMsgsTtlSec)
      .exec(),
  ]);
}

// The page already refuses to send links, so one reaching the server came
// from a bot or a modified page. Refuse it; after a few, block the IP.
async function linkStrike(conn) {
  const r = store.redis();
  const key = K.links(conn.ipHash);
  const res = await r.multi().incr(key).expire(key, config.linkStrikeWindowSec).exec();
  if (res[0][1] >= config.linkStrikes) {
    await r.set(K.ban(conn.ipHash), "links", "EX", config.linkBanSeconds);
    return fatal(conn, 4010, banMessage("links"));
  }
  send(conn, { type: "error", message: "Links aren't allowed here." });
}

async function skip(conn) {
  if (conn.state !== "chatting" || !allow(conn, "control")) return;
  const r = await store.endChat(conn.sid, Date.now(), { expect: conn.partner, minStay: config.minStayMs });
  if (r.status === "denied") return send(conn, { type: "skip_denied", remainingMs: r.remainingMs });
  if (r.status === "ended") {
    await store.deliver(r.partner, { t: "ended", reason: "skipped", from: conn.sid });
    conn.state = "ended";
    conn.partner = null;
    send(conn, { type: "ended", reason: "you_skipped" });
  }
}

async function report(conn, msg) {
  if (!allow(conn, "control")) return;
  const reason = REPORT_REASONS.has(msg.reason) ? msg.reason : "other";
  const r = store.redis();
  const now = Date.now();

  // Who: the current stranger, or the last one if that chat ended < 2 min ago.
  let target = conn.state === "chatting" ? conn.partner : null;
  if (!target) {
    const last = await r.hget(K.last, conn.sid);
    if (last) {
      const [who, at] = last.split("|");
      if (now - Number(at) < config.reportWindowMs) target = who;
    }
  }
  if (!target) return send(conn, { type: "error", message: "There's no recent chat to report." });
  conn.reported ||= new Set();
  if (conn.reported.has(target)) return send(conn, { type: "reported" });
  conn.reported.add(target);

  const [targetIp, recent] = await Promise.all([r.hget(K.ipof, target), r.lrange(K.recent(target), 0, -1)]);
  const entry = {
    id: crypto.randomUUID(),
    at: new Date(now).toISOString(),
    reason,
    reportedIp: targetIp || null, // keyed hash, not the address
    reporterIp: conn.ipHash,
    messages: recent.reverse(), // reported person's last few messages, oldest first
  };
  await r.multi().lpush(K.reports, JSON.stringify(entry)).ltrim(K.reports, 0, 999).exec();
  pruneReports().catch(() => {});

  // Ban after reports from enough different people within 24 h.
  if (targetIp && targetIp !== conn.ipHash) {
    const res = await r
      .multi()
      .sadd(K.rep(targetIp), conn.ipHash)
      .scard(K.rep(targetIp))
      .expire(K.rep(targetIp), 86_400)
      .exec();
    const count = res[1][1];
    if (count >= config.reportsToBan) {
      await r.set(K.ban(targetIp), "reports", "EX", config.banSeconds);
      await store.deliver(target, { t: "kick", why: "reports" });
    }
  }

  // Reporting ends the chat at once, even during the 15-second lock.
  if (conn.state === "chatting") {
    const e = await store.endChat(conn.sid, now, { expect: target });
    if (e.status === "ended") await store.deliver(target, { t: "ended", reason: "left", from: conn.sid });
    conn.state = "ended";
    conn.partner = null;
  }
  send(conn, { type: "reported" });
}

async function pruneReports() {
  const r = store.redis();
  const cutoff = Date.now() - config.reportRetentionDays * 86_400_000;
  for (let i = 0; i < 50; i++) {
    const oldest = await r.lindex(K.reports, -1);
    if (!oldest || Date.parse(JSON.parse(oldest).at) >= cutoff) return;
    await r.rpop(K.reports);
  }
}

// After a dropped connection (for example Vercel's time limit), the page
// reconnects and asks for its old session back.
async function resume(conn, msg) {
  if (!allow(conn, "control")) return;
  const old = msg.sid;
  const r = store.redis();
  const seen = UUID.test(String(old)) ? Number(await r.zscore(K.alive, old)) : 0;
  if (!seen || Date.now() - seen > config.aliveWindowMs || old === conn.sid) {
    return send(conn, { type: "resume_failed" });
  }
  // Drop the fresh session this connection started with.
  const fresh = conn.sid;
  detachLocal(conn);
  await store.forget(fresh);

  await attach(conn, old);
  const [verified, partner, matchedAt, queued] = await Promise.all([
    r.hget(K.verified, old),
    r.hget(K.partner, old),
    r.hget(K.matched, old),
    r.sismember(K.queued, old),
  ]);
  conn.verified = verified === "1";
  conn.partner = partner;
  conn.matchedAt = Number(matchedAt) || 0;
  conn.state = partner ? "chatting" : queued ? "searching" : "ended";
  conn.announcedSearch = conn.state === "searching";
  send(conn, {
    type: "resumed",
    sid: old,
    state: conn.state,
    verified: conn.verified,
    lockRemainingMs: partner ? Math.max(0, conn.matchedAt + config.minStayMs - Date.now()) : 0,
  });
  await pump(conn);
}

// ---------- background work, per instance ----------

let timersStarted = false;
function startTimers() {
  if (timersStarted) return;
  timersStarted = true;

  // Heartbeat, partner check and re-matching people still waiting.
  setInterval(async () => {
    if (!conns.size) return;
    const now = Date.now();
    const r = store.redis();
    try {
      const p = r.pipeline();
      for (const [sid, c] of conns) {
        p.zadd(K.alive, now, sid);
        p.zadd(K.ipc(c.ipHash), now, c.id).pexpire(K.ipc(c.ipHash), 60_000);
      }
      await p.exec();

      for (const c of [...conns.values()]) {
        if (c.state === "chatting" && c.partner) {
          const seen = Number(await r.zscore(K.alive, c.partner));
          if (!seen || now - seen > config.aliveWindowMs) {
            const e = await store.endChat(c.sid, now, { expect: c.partner });
            if (e.status === "ended" || e.status === "none") {
              c.state = "ended";
              c.partner = null;
              send(c, { type: "ended", reason: "left" });
            }
          }
        } else if (c.state === "searching") {
          await tryMatch(c);
        }
      }
    } catch (e) {
      console.error("[heartbeat]", e.message);
    }
  }, config.heartbeatMs).unref();

  // Online count.
  setInterval(async () => {
    if (!conns.size) return;
    try {
      const count = await store.redis().zcount(K.alive, Date.now() - config.aliveWindowMs, "+inf");
      for (const c of conns.values()) send(c, { type: "online", count });
    } catch {}
  }, 10_000).unref();

  // Clean up sessions gone for more than a minute (one instance at a time).
  setInterval(async () => {
    const r = store.redis();
    try {
      if (!(await r.set(K.janitor, instanceId, "PX", 25_000, "NX"))) return;
      const stale = await r.zrangebyscore(K.alive, "-inf", Date.now() - 60_000, "LIMIT", 0, 200);
      for (const sid of stale) if (!conns.has(sid)) await endSession(sid);
    } catch (e) {
      console.error("[janitor]", e.message);
    }
  }, 30_000).unref();

  // Close sockets that went quiet: no pong and no message (the page sends a
  // ping message every 20 s) for a whole round.
  setInterval(() => {
    for (const c of conns.values()) {
      if (!c.alive) {
        c.ws.terminate();
        continue;
      }
      c.alive = false;
      try {
        c.ws.ping();
      } catch {}
    }
  }, 45_000).unref();
}

// ---------- wiring ----------

export function attachChat(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  listen();
  startTimers();

  server.on("upgrade", (req, socket, head) => {
    const path = new URL(req.url, "http://x").pathname;
    if (path !== WS_PATH || !originAllowed(req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, req));
  });
  return wss;
}

async function onConnection(ws, req) {
  const ip = clientIp(req);
  const conn = {
    ws,
    id: `${instanceId}.${++connSeq}`,
    ip,
    ipHash: hashIp(ip),
    sid: null,
    state: "idle",
    partner: null,
    matchedAt: 0,
    verified: false,
    alive: true,
    rate: {},
    flood: [],
    queue: Promise.resolve(),
  };
  ws.on("pong", () => (conn.alive = true));

  // Messages are handled one at a time, in order, per connection.
  ws.on("message", (raw) => {
    conn.alive = true;
    const now = Date.now();
    conn.flood.push(now);
    while (conn.flood.length && now - conn.flood[0] > 10_000) conn.flood.shift();
    if (conn.flood.length > config.floodMax) return fatal(conn, 4008, "Too many messages.");
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== "string") return;
    conn.queue = conn.queue
      .then(() => (conn.sid ? onMessage(conn, msg) : null))
      .catch((e) => {
        console.error("[message]", e.message);
        send(conn, { type: "error", message: "Something went wrong. Try again." });
      });
  });

  ws.on("close", (code) => {
    conn.closed = true;
    conn.queue.then(() => onClose(conn, code)).catch((e) => console.error("[close]", e.message));
  });

  // Admission: bans and per-IP limits.
  try {
    const r = store.redis();
    const now = Date.now();
    const minute = Math.floor(now / 60_000);
    const [[, banned], [, newConns], , , [, open]] = await r
      .multi()
      .get(K.ban(conn.ipHash))
      .incr(K.ipNew(conn.ipHash, minute))
      .expire(K.ipNew(conn.ipHash, minute), 120)
      .zremrangebyscore(K.ipc(conn.ipHash), "-inf", now - 30_000)
      .zcard(K.ipc(conn.ipHash))
      .exec();
    if (banned) return fatal(conn, 4010, banMessage(banned));
    if (newConns > config.maxNewConnPerIpPerMin || open >= config.maxConnPerIp) {
      return fatal(conn, 4008, "Too many connections from your network. Try again in a minute.");
    }
    await r.multi().zadd(K.ipc(conn.ipHash), now, conn.id).pexpire(K.ipc(conn.ipHash), 60_000).exec();
    if (conn.closed) return;
    await attach(conn, crypto.randomUUID());
    if (conn.closed) return;
    const count = await r.zcount(K.alive, now - config.aliveWindowMs, "+inf");
    send(conn, {
      type: "hello",
      sid: conn.sid,
      minStayMs: config.minStayMs,
      turnstileSiteKey: turnstileOn() ? config.turnstileSiteKey || null : null,
    });
    send(conn, { type: "online", count });
  } catch (e) {
    console.error("[connect]", e.message);
    fatal(conn, 1011, "The server is busy. Try again shortly.");
  }
}

async function onClose(conn, code) {
  store.redis().zrem(K.ipc(conn.ipHash), conn.id).catch(() => {});
  if (!conn.sid || conn.replaced) return;
  detachLocal(conn);
  // Tab closed or left on purpose: end the chat now. Otherwise (dropped
  // connection, Vercel's time limit) keep the session for a reconnect; the
  // heartbeat check ends it if nobody comes back. Our own refusals
  // (4001-4999: banned, limits) end it too.
  const deliberate = conn.leaving || code === 1000 || code === 1001 || (code > 4000 && code < 5000);
  if (deliberate) await endSession(conn.sid);
}
