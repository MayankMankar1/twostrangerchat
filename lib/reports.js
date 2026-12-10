// Admin endpoint for reports: /api/reports
//
//   GET  with header  Authorization: Bearer <ADMIN_TOKEN>
//        → the latest reports, newest first
//   POST with the same header and JSON {"unban": "<reportedIp hash>"}
//        → lifts a ban early
//
// Without ADMIN_TOKEN set, the endpoint doesn't exist (404).

import crypto from "node:crypto";
import { config } from "./config.js";
import { redis, K } from "./store.js";

function tokenOk(req) {
  const header = String(req.headers.authorization || "");
  const given = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(config.adminToken).digest();
  return given.length > 0 && crypto.timingSafeEqual(a, b);
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body, null, 2));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 10_000) reject(new Error("too large"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

export default async function reportsHandler(req, res) {
  if (!config.adminToken) return json(res, 404, { error: "Not found" });
  if (!tokenOk(req)) return json(res, 401, { error: "Unauthorized" });

  const r = redis();
  if (req.method === "GET") {
    const items = await r.lrange(K.reports, 0, 199);
    const reports = items.map((s) => JSON.parse(s));
    const banned = {};
    for (const ip of new Set(reports.map((x) => x.reportedIp).filter(Boolean))) {
      const ttl = await r.ttl(K.ban(ip));
      if (ttl > 0) banned[ip] = `${Math.ceil(ttl / 3600)}h left`;
    }
    return json(res, 200, { count: reports.length, banned, reports });
  }

  if (req.method === "POST") {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return json(res, 400, { error: "Send JSON like {\"unban\": \"<hash>\"}" });
    }
    if (typeof body.unban !== "string" || !/^[0-9a-f]{32}$/.test(body.unban)) {
      return json(res, 400, { error: "unban must be a reportedIp hash from the list" });
    }
    await r.multi().del(K.ban(body.unban)).del(K.rep(body.unban)).exec();
    return json(res, 200, { ok: true, unbanned: body.unban });
  }

  return json(res, 405, { error: "Method not allowed" });
}
