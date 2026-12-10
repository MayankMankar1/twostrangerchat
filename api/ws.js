// Vercel Function: the chat's WebSocket endpoint at /api/ws.
// Vercel's docs export a plain http.Server and attach `ws` to it:
// https://vercel.com/docs/functions/websockets

import http from "node:http";
import { attachChat } from "../lib/chat.js";

const server = http.createServer((req, res) => {
  res.writeHead(426, { "content-type": "text/plain" });
  res.end("This endpoint only accepts WebSocket connections.");
});
attachChat(server);

export default server;
