// Shared state in Redis. On Vercel each connection can land on a different
// function instance, so the queue, the pairs and message delivery all live
// here instead of in one process's memory.
//
// Keys (prefix "lg:" by default):
//   queue    list  sessions waiting, in arrival order
//   queued   set   same sessions, for a fast "already waiting?" check
//   partner  hash  sid -> partner sid
//   matched  hash  sid -> time the current chat started (ms)
//   last     hash  sid -> "partnerSid|endedAtMs" for the last chat
//   alive    zset  sid -> last heartbeat (ms)
//   verified hash  sid -> 1 once the bot check and 18+ agreement passed
//   owner    hash  sid -> connection id that currently holds the session
//   ipof     hash  sid -> hashed IP (for reports and bans)
//   mb:<sid>       list  mailbox: events waiting for that session
//   recent:<sid>   list  that person's last few messages (for reports)
//   ipc:<ip>       zset  open connections from one IP
//   ban:<ip>       text  banned IP: why ("reports" or "links"), with expiry
//   links:<ip>     count blocked link attempts in the last 10 minutes
//   rep:<ip>       set   distinct reporters of one IP in the last 24 h
//   reports        list  recorded reports, newest first
//
// Fixed keys go to scripts through KEYS so this also runs on Upstash.

import Redis from "ioredis";
import { config } from "./config.js";

const P = config.keyPrefix;
export const K = {
  queue: P + "queue",
  queued: P + "queued",
  partner: P + "partner",
  matched: P + "matched",
  last: P + "last",
  alive: P + "alive",
  verified: P + "verified",
  owner: P + "owner",
  ipof: P + "ipof",
  reports: P + "reports",
  janitor: P + "janitor",
  mb: (sid) => `${P}mb:${sid}`,
  recent: (sid) => `${P}recent:${sid}`,
  ipc: (ip) => `${P}ipc:${ip}`,
  ipNew: (ip, minute) => `${P}ipnew:${ip}:${minute}`,
  ipFind: (ip, minute) => `${P}ipfind:${ip}:${minute}`,
  ban: (ip) => `${P}ban:${ip}`,
  rep: (ip) => `${P}rep:${ip}`,
  links: (ip) => `${P}links:${ip}`,
  notify: (sid) => `${P}n:${sid}`,
};

// Pair `sid` with the first suitable person waiting, or queue it.
// Skips people who are gone, already paired, or who just left `sid`.
const MATCH = `
local q, qd, pr, ma, al, ls = KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[5], KEYS[6]
local sid, now, win, cool, lim = ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5])
if redis.call('HEXISTS', pr, sid) == 1 then return {'busy'} end
local function justLeft(a, b)
  local v = redis.call('HGET', ls, a)
  if not v then return false end
  local sep = string.find(v, '|', 1, true)
  if not sep then return false end
  return string.sub(v, 1, sep - 1) == b and now - tonumber(string.sub(v, sep + 1)) < cool
end
local cands = redis.call('LRANGE', q, 0, lim - 1)
for _, c in ipairs(cands) do
  if c ~= sid then
    local seen = tonumber(redis.call('ZSCORE', al, c) or '0')
    if seen < now - win or redis.call('HEXISTS', pr, c) == 1 then
      redis.call('LREM', q, 0, c)
      redis.call('SREM', qd, c)
    elseif not justLeft(sid, c) and not justLeft(c, sid) then
      redis.call('LREM', q, 0, c)
      redis.call('SREM', qd, c)
      redis.call('LREM', q, 0, sid)
      redis.call('SREM', qd, sid)
      redis.call('HSET', pr, sid, c)
      redis.call('HSET', pr, c, sid)
      redis.call('HSET', ma, sid, now)
      redis.call('HSET', ma, c, now)
      return {'matched', c}
    end
  end
end
if redis.call('SADD', qd, sid) == 1 then redis.call('RPUSH', q, sid) end
return {'queued'}
`;

// End sid's chat. With minStay > 0 it refuses while the lock is on.
// With an expected partner it only ends that particular chat.
const END = `
local pr, ma, ls = KEYS[1], KEYS[2], KEYS[3]
local sid, now, expect, minStay = ARGV[1], tonumber(ARGV[2]), ARGV[3], tonumber(ARGV[4])
local p = redis.call('HGET', pr, sid)
if not p then return {'none'} end
if expect ~= '' and expect ~= p then return {'none'} end
local started = tonumber(redis.call('HGET', ma, sid) or '0')
if minStay > 0 and now - started < minStay then
  return {'denied', tostring(minStay - (now - started))}
end
redis.call('HDEL', pr, sid)
redis.call('HDEL', ma, sid)
if redis.call('HGET', pr, p) == sid then
  redis.call('HDEL', pr, p)
  redis.call('HDEL', ma, p)
end
redis.call('HSET', ls, sid, p .. '|' .. now)
redis.call('HSET', ls, p, sid .. '|' .. now)
return {'ended', p}
`;

// Take everything from a mailbox at once, so two readers never split it.
const DRAIN = `
local items = redis.call('LRANGE', KEYS[1], 0, -1)
if #items > 0 then redis.call('DEL', KEYS[1]) end
return items
`;

let cmd = null;
let sub = null;

export function redis() {
  if (!cmd) {
    cmd = new Redis(config.redisUrl, { maxRetriesPerRequest: 3, enableAutoPipelining: true });
    cmd.on("error", (e) => console.error("[redis]", e.message));
    cmd.defineCommand("lgMatch", { numberOfKeys: 6, lua: MATCH });
    cmd.defineCommand("lgEnd", { numberOfKeys: 3, lua: END });
    cmd.defineCommand("lgDrain", { numberOfKeys: 1, lua: DRAIN });
  }
  return cmd;
}

// A second connection just for pub/sub (a subscribed connection can't run
// other commands).
export function subscriber() {
  if (!sub) {
    sub = redis().duplicate();
    sub.on("error", (e) => console.error("[redis sub]", e.message));
  }
  return sub;
}

export async function match(sid, now) {
  const r = await redis().lgMatch(
    K.queue, K.queued, K.partner, K.matched, K.alive, K.last,
    sid, now, config.aliveWindowMs, config.rematchCooldownMs, 50,
  );
  return { status: r[0], partner: r[1] };
}

export async function endChat(sid, now, { expect = "", minStay = 0 } = {}) {
  const r = await redis().lgEnd(K.partner, K.matched, K.last, sid, now, expect, minStay);
  return r[0] === "denied"
    ? { status: "denied", remainingMs: Number(r[1]) }
    : { status: r[0], partner: r[1] };
}

export async function leaveQueue(sid) {
  await redis().multi().lrem(K.queue, 0, sid).srem(K.queued, sid).exec();
}

// Put an event in a session's mailbox and wake whoever holds it.
export async function deliver(sid, event) {
  await redis()
    .multi()
    .rpush(K.mb(sid), JSON.stringify(event))
    .pexpire(K.mb(sid), 120_000)
    .publish(K.notify(sid), "1")
    .exec();
}

export async function drain(sid) {
  const items = await redis().lgDrain(K.mb(sid));
  return items.map((s) => JSON.parse(s));
}

// Remove every trace of a session that is gone for good.
export async function forget(sid) {
  await redis()
    .multi()
    .lrem(K.queue, 0, sid)
    .srem(K.queued, sid)
    .zrem(K.alive, sid)
    .hdel(K.last, sid)
    .hdel(K.verified, sid)
    .hdel(K.owner, sid)
    .hdel(K.ipof, sid)
    .del(K.mb(sid))
    .exec();
}
