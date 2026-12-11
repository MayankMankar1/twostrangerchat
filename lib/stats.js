// Private live numbers at /api/stats?token=<STATS_TOKEN>
// Only counts, nothing about anyone. Without STATS_TOKEN set in Vercel, the
// page doesn't exist (404).

import crypto from "node:crypto";
import { config } from "./config.js";
import { redis, K } from "./store.js";

function tokenOk(given) {
  const want = process.env.STATS_TOKEN || "";
  const a = crypto.createHash("sha256").update(String(given || "")).digest();
  const b = crypto.createHash("sha256").update(want).digest();
  return Boolean(given) && crypto.timingSafeEqual(a, b);
}

function json(res, status, body) {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-robots-tag": "noindex",
  });
  res.end(JSON.stringify(body, null, 2));
}

export default async function stats(req, res) {
  if (!process.env.STATS_TOKEN) return json(res, 404, { error: "Not found" });
  const url = new URL(req.url, "http://x");
  const header = String(req.headers.authorization || "");
  const given = url.searchParams.get("token") || (header.startsWith("Bearer ") ? header.slice(7) : "");
  if (!tokenOk(given)) return json(res, 401, { error: "Wrong or missing token" });

  const now = Date.now();
  const [online, waiting, inChats] = await Promise.all([
    redis().zcount(K.alive, now - config.aliveWindowMs, "+inf"),
    redis().scard(K.queued),
    redis().hlen(K.partner),
  ]);
  return json(res, 200, {
    online, // people with the site open right now (heartbeat in the last minute)
    waiting, // looking for a stranger
    chatting: inChats, // people in a chat (2 per chat)
    chats: Math.floor(inChats / 2),
    at: new Date(now).toISOString(),
  });
}
