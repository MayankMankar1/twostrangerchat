// All settings in one place. Every value can be overridden with an
// environment variable of the same name (set them in Vercel → Settings →
// Environment Variables).

import crypto from "node:crypto";

const env = process.env;
const num = (name, fallback) => {
  const v = Number(env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

export const ON_VERCEL = env.VERCEL === "1";

// Cloudflare's official test keys: the widget always passes. Used only when
// running locally without real keys. https://developers.cloudflare.com/turnstile/troubleshooting/testing/
const TEST_SITE_KEY = "1x00000000000000000000AA";
const TEST_SECRET_KEY = "1x0000000000000000000000000000000AA";

export const config = {
  redisUrl: env.REDIS_URL || env.KV_URL || "redis://127.0.0.1:6379",
  keyPrefix: env.KEY_PREFIX || "lg:",

  // Chat rules
  minStayMs: num("MIN_STAY_MS", 15_000),
  maxMsgLen: num("MAX_MSG_LEN", 1000),
  rematchCooldownMs: num("REMATCH_COOLDOWN_MS", 20_000),

  // A session counts as gone when its heartbeat is this old. Covers the
  // reconnect when Vercel closes a connection at the function's time limit.
  aliveWindowMs: num("ALIVE_WINDOW_MS", 20_000),
  heartbeatMs: 5_000,

  // Per-connection limits: [max events, window ms]
  limits: {
    msg: [num("RATE_MSG_MAX", 6), 3_000],
    typing: [20, 10_000],
    control: [12, 10_000], // find, cancel, skip, report, verify, resume
  },
  // Events beyond this in 10 s close the connection outright.
  floodMax: 200,

  // Per-IP limits
  maxConnPerIp: num("MAX_CONN_PER_IP", 10),
  maxNewConnPerIpPerMin: num("MAX_NEW_CONN_PER_IP_PER_MIN", 30),
  maxFindsPerIpPerMin: num("MAX_FINDS_PER_IP_PER_MIN", 40),

  // Reports and bans
  reportWindowMs: 2 * 60_000, // can report the last stranger up to 2 min after the chat
  reportsToBan: num("REPORTS_TO_BAN", 3), // from different people, within 24 h
  banSeconds: num("BAN_SECONDS", 24 * 3600),
  reportRetentionDays: 30,

  // Links are blocked in the page before sending. A link that still reaches
  // the server came from a bot or a modified page: after this many in
  // 10 minutes from one IP, that IP is blocked for an hour.
  linkStrikes: num("LINK_STRIKES", 3),
  linkStrikeWindowSec: 600,
  linkBanSeconds: num("LINK_BAN_SECONDS", 3600),
  recentMsgsKept: 5, // last N messages per person, attached to a report
  recentMsgsTtlSec: 600,

  // Allowed page origins, comma-separated. Empty = same host as the request.
  allowedOrigins: (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter(Boolean),

  // Bot check. Required on Vercel unless TURNSTILE_DISABLED=1.
  turnstileDisabled: env.TURNSTILE_DISABLED === "1",
  turnstileSiteKey: env.TURNSTILE_SITE_KEY || (ON_VERCEL ? "" : TEST_SITE_KEY),
  turnstileSecretKey: env.TURNSTILE_SECRET_KEY || (ON_VERCEL ? "" : TEST_SECRET_KEY),

  adminToken: env.ADMIN_TOKEN || "",
};

// IP addresses are never stored as-is. They're turned into a keyed hash, so
// limits and bans work without keeping the address itself.
const ipKey =
  env.IP_HASH_SECRET ||
  crypto.createHash("sha256").update("ip-hash:" + config.redisUrl).digest("hex");

export function hashIp(ip) {
  return crypto.createHmac("sha256", ipKey).update(String(ip)).digest("hex").slice(0, 32);
}
