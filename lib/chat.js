// The chat server: one of these runs in every Vercel function instance
// (and once locally). Instances share working memory through Redis.
//
// Privacy: the server never reads or keeps anyone's IP address, and never
// saves a message. Messages pass through on their way to the other person.

import crypto from "node:crypto";
import { WebSocketServer } from "ws";
import { config, turnstileOn, redisTarget } from "./config.js";
import * as store from "./store.js";
import { hasLink } from "../public/linkcheck.js";

const { K } = store;
const WS_PATH = "/api/ws";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const instanceId = crypto.randomBytes(4).toString("hex");
let connSeq = 0;
const conns = new Map(); // sid -> connection held by this instance


// ---------- small helpers ----------

function send(conn, obj) {
  if (conn.ws.readyState === conn.ws.OPEN) conn.ws.send(JSON.stringify(obj));
}

// retry: a passing problem (the page keeps reconnecting) rather than a refusal.
function fatal(conn, code, message, retry = false) {
  send(conn, { type: "fatal", message, retry });
  conn.ws.close(code, message.slice(0, 100));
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

// Simple sliding-window counter per connection, in memory only.
function allow(conn, kind) {
  const [max, windowMs] = config.limits[kind];
  const now = Date.now();
  const list = (conn.rate[kind] ||= []);
  while (list.length && now - list[0] >= windowMs) list.shift();
  if (list.length >= max) return false;
  list.push(now);
  return true;
}

async function checkTurnstile(token) {
  if (!config.turnstileSecretKey) return false;
  try {
    const body = new URLSearchParams({ secret: config.turnstileSecretKey, response: token });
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
  store.redis(); // throws RedisMissingError before anything is set up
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
  // After the Redis connection comes back, collect anything published while
  // it was down, so no message is left waiting in a mailbox.
  store.subscriber().on("ready", () => {
    for (const c of conns.values()) pump(c);
  });
  subscribed = true;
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
      conn.partnerAway = false;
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
        conn.partnerAway = false;
        send(conn, { type: "ended", reason: ev.reason });
      }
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
  // The bot check runs only when both Turnstile keys are set.
  if (turnstileOn()) {
    if (typeof msg.token !== "string" || msg.token.length > 4096 || !(await checkTurnstile(msg.token))) {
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
  conn.state = "searching";
  conn.partner = null;
  conn.announcedSearch = false;
  await tryMatch(conn);
}

async function tryMatch(conn) {
  const now = Date.now();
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
  if (hasLink(text)) {
    // The page already refuses links, so this came from a bot or a modified
    // page. Never deliver it; after a few, close the connection.
    conn.linkStrikes = (conn.linkStrikes || 0) + 1;
    if (conn.linkStrikes >= config.linkStrikes) return fatal(conn, 4009, "Links aren't allowed here.");
    return send(conn, { type: "error", message: "Links aren't allowed here." });
  }
  await store.deliver(conn.partner, { t: "msg", text, from: conn.sid });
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

  // Heartbeat, partner check and re-matching people still waiting. A couple
  // of Redis commands per server copy per round, however many people it holds.
  setInterval(async () => {
    if (!conns.size) return;
    const now = Date.now();
    try {
      await store.heartbeat([...conns.keys()], now);

      const chatting = [...conns.values()].filter((c) => c.state === "chatting" && c.partner);
      const seen = await store.lastSeen(chatting.map((c) => c.partner));
      for (const [i, c] of chatting.entries()) {
        const quiet = now - seen.at(i);
        if (!seen.at(i) || quiet > config.aliveWindowMs) {
          // Gone for a full minute: end the chat.
          const e = await store.endChat(c.sid, now, { expect: c.partner });
          if (e.status === "ended" || e.status === "none") {
            c.state = "ended";
            c.partner = null;
            c.partnerAway = false;
            send(c, { type: "ended", reason: "left" });
          }
        } else if (quiet > config.awayAfterMs && !c.partnerAway) {
          c.partnerAway = true;
          send(c, { type: "partner_away" });
        } else if (quiet <= config.awayAfterMs && c.partnerAway) {
          c.partnerAway = false;
          send(c, { type: "partner_back" });
        }
      }

      for (const c of [...conns.values()]) if (c.state === "searching") await tryMatch(c);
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
  }, 30_000).unref();

  // Clear out sessions gone for more than a minute (one instance at a time).
  setInterval(async () => {
    if (!redisTarget.url) return; // nothing to clean without Redis
    try {
      const r = store.redis();
      if (!(await r.set(K.janitor, instanceId, "PX", 25_000, "NX"))) return;
      const stale = await r.zrangebyscore(K.alive, "-inf", Date.now() - config.aliveWindowMs - 30_000, "LIMIT", 0, 200);
      for (const sid of stale) if (!conns.has(sid)) await endSession(sid);
    } catch (e) {
      console.error("[janitor]", e.message);
    }
  }, 30_000).unref();

  // Close sockets that went silent: no pong and no message for 2 minutes.
  // The page sends a ping every 20 s, but browsers slow timers in background
  // tabs to about once a minute, so this is kept generous.
  setInterval(() => {
    const now = Date.now();
    for (const c of conns.values()) {
      if (now - c.lastSeen > 120_000) {
        c.ws.terminate();
        continue;
      }
      try {
        c.ws.ping();
      } catch {}
    }
  }, 30_000).unref();
}

// ---------- wiring ----------

export function attachChat(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  startTimers();

  server.on("upgrade", (req, socket, head) => {
    const path = new URL(req.url, "http://x").pathname;
    if (path !== WS_PATH || !originAllowed(req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws));
  });
  return wss;
}

async function onConnection(ws) {
  const conn = {
    ws,
    id: `${instanceId}.${++connSeq}`,
    sid: null,
    state: "idle",
    partner: null,
    matchedAt: 0,
    verified: false,
    lastSeen: Date.now(),
    rate: {},
    flood: [],
    queue: Promise.resolve(),
  };
  ws.on("pong", () => (conn.lastSeen = Date.now()));

  // Messages are handled one at a time, in order, per connection.
  ws.on("message", (raw) => {
    const now = Date.now();
    conn.lastSeen = now;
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

  try {
    listen();
    await attach(conn, crypto.randomUUID());
    if (conn.closed) return;
    const count = await store.redis().zcount(K.alive, Date.now() - config.aliveWindowMs, "+inf");
    send(conn, {
      type: "hello",
      sid: conn.sid,
      minStayMs: config.minStayMs,
      turnstileSiteKey: turnstileOn() ? config.turnstileSiteKey || null : null,
    });
    send(conn, { type: "online", count });
  } catch (e) {
    if (e instanceof store.RedisMissingError) {
      console.error("[connect] No Redis found. Connect a Redis database to the Vercel project and redeploy.");
      return fatal(conn, 4012, "This site's database isn't connected yet.");
    }
    console.error("[connect]", e.message);
    fatal(conn, 1011, "The server can't reach its database. Retrying…", true);
  }
}

async function onClose(conn, code) {
  if (!conn.sid || conn.replaced) return;
  detachLocal(conn);
  // Left on purpose (the page says "bye" when it closes): end the chat now.
  // Any other close (Vercel's time limit, a phone switching networks or
  // apps) keeps the session for a minute so the page can reconnect and
  // carry on. Close codes alone can't tell these apart: Vercel's cut and a
  // closed tab can look the same. Our own refusals (4001-4999) end it too.
  const deliberate = conn.leaving || (code > 4000 && code < 5000);
  if (deliberate) await endSession(conn.sid);
}
