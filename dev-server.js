// Local development server. On Vercel this file isn't used: Vercel serves
// public/ and runs api/ws.js and api/health.js itself.
//
// It mimics Vercel: the same security headers from vercel.json, clean URLs
// (/terms → terms.html), the WebSocket at /api/ws and the setup check at /api/health.
// Needs Redis: REDIS_URL, or a local Redis on the default port.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { attachChat } from "./lib/chat.js";
import health from "./lib/health.js";
import stats from "./lib/stats.js";

const root = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(root, "public");
const PORT = Number(process.env.PORT) || 3000;

const vercel = JSON.parse(fs.readFileSync(path.join(root, "vercel.json"), "utf8"));
const securityHeaders = Object.fromEntries(
  vercel.headers[0].headers
    .filter((h) => h.key !== "Strict-Transport-Security") // HSTS only makes sense over HTTPS
    .map((h) => [h.key, h.value]),
);

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
};

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://x");
  if (pathname === "/api/stats") {
    return stats(req, res).catch((e) => {
      res.writeHead(500);
      res.end(e.message);
    });
  }
  if (pathname === "/api/health") {
    return health(req, res).catch((e) => {
      res.writeHead(500);
      res.end(e.message);
    });
  }

  let rel;
  try {
    rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1));
  } catch {
    res.writeHead(400, securityHeaders);
    return res.end();
  }
  if (!path.extname(rel)) rel += ".html"; // clean URLs, like Vercel
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) {
    res.writeHead(403, securityHeaders);
    return res.end();
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { ...securityHeaders, "content-type": "text/plain" });
      return res.end("Not found");
    }
    res.writeHead(200, { ...securityHeaders, "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
    res.end(data);
  });
});

attachChat(server);
server.listen(PORT, () => console.log(`Chat running at http://localhost:${PORT}`));
