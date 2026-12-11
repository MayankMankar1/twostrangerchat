// Working memory in Redis. On Vercel each connection can land on a different
// function instance, so the copies need one shared place to see who is
// waiting, who is paired, and to hand messages to each other.
//
// Nothing about a person is kept: no IP, no names, no message history. Every
// entry is keyed by a random session ID and disappears when the session ends
// (at most about a minute after someone leaves).
//
// Keys (prefix "lg:" by default):
//   queue    list  sessions waiting, in arrival order
//   queued   set   same sessions, for a fast "already waiting?" check
//   partner  hash  sid -> partner sid
//   matched  hash  sid -> time the current chat started (ms)
//   last     hash  sid -> "partnerSid|endedAtMs", so two people who just
//                  parted aren't re-matched at once
//   alive    zset  sid -> last heartbeat (ms)
//   verified hash  sid -> 1 once the bot check and 18+ agreement passed
//   owner    hash  sid -> connection id that currently holds the session
//   mb:<sid>       list  a message on its way to that session; removed the
//                  moment it's delivered, and expires after 2 minutes anyway
//
// Fixed keys go to scripts through KEYS so this also runs on Upstash.

import Redis from "ioredis";
import { config, redisTarget } from "./config.js";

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
  janitor: P + "janitor",
  mb: (sid) => `${P}mb:${sid}`,
  notify: (sid) => `${P}n:${sid}`,
};

export class RedisMissingError extends Error {}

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

// Deliver an event: queue it in the mailbox and wake the holder. One
// command instead of four, to stay well inside Upstash's free quota.
const DELIVER = `
redis.call('RPUSH', KEYS[1], ARGV[1])
redis.call('PEXPIRE', KEYS[1], 120000)
redis.call('PUBLISH', ARGV[2], '1')
return 1
`;

// Last heartbeat of each session in ARGV (0 if gone), in one command.
const SCORES = `
local out = {}
for i, sid in ipairs(ARGV) do
  out[i] = redis.call('ZSCORE', KEYS[1], sid) or '0'
end
return out
`;

// Clear every trace of a session that is gone for good.
const FORGET = `
local sid = ARGV[1]
redis.call('LREM', KEYS[1], 0, sid)
redis.call('SREM', KEYS[2], sid)
redis.call('ZREM', KEYS[3], sid)
for i = 4, 8 do redis.call('HDEL', KEYS[i], sid) end
redis.call('DEL', KEYS[9])
return 1
`;

let cmd = null;
let sub = null;

export function redis() {
  if (!cmd) {
    if (!redisTarget.url) {
      throw new RedisMissingError("No Redis is connected to this Vercel project.");
    }
    cmd = new Redis(redisTarget.url, { maxRetriesPerRequest: 3, enableAutoPipelining: true });
    cmd.on("error", (e) => console.error("[redis]", e.message));
    cmd.defineCommand("lgMatch", { numberOfKeys: 6, lua: MATCH });
    cmd.defineCommand("lgEnd", { numberOfKeys: 3, lua: END });
    cmd.defineCommand("lgDrain", { numberOfKeys: 1, lua: DRAIN });
    cmd.defineCommand("lgDeliver", { numberOfKeys: 1, lua: DELIVER });
    cmd.defineCommand("lgScores", { numberOfKeys: 1, lua: SCORES });
    cmd.defineCommand("lgForget", { numberOfKeys: 9, lua: FORGET });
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
  await redis().lgDeliver(K.mb(sid), JSON.stringify(event), K.notify(sid));
}

// Mark every session held by this server copy as alive: one command.
export async function heartbeat(sids, now) {
  if (!sids.length) return;
  await redis().zadd(K.alive, ...sids.flatMap((sid) => [now, sid]));
}

// Last heartbeat (ms) for each of these sessions, 0 if gone: one command.
export async function lastSeen(sids) {
  if (!sids.length) return [];
  const r = await redis().lgScores(K.alive, ...sids);
  return r.map(Number);
}

export async function drain(sid) {
  const items = await redis().lgDrain(K.mb(sid));
  return items.map((s) => JSON.parse(s));
}

// Remove every trace of a session that is gone for good.
export async function forget(sid) {
  await redis().lgForget(
    K.queue, K.queued, K.alive, K.last, K.verified, K.owner, K.partner, K.matched, K.mb(sid),
    sid,
  );
}
