// All settings in one place. Every value can be overridden with an
// environment variable of the same name (Vercel → Settings → Environment
// Variables).

const env = process.env;
const num = (name, fallback) => {
  const v = Number(env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

export const ON_VERCEL = env.VERCEL === "1";

// Find the Redis address. Vercel's integrations name it differently
// (REDIS_URL, KV_URL, UPSTASH_KV_URL, or with a custom prefix), so take the
// well-known names first, then any variable holding a redis:// address.
function findRedis() {
  for (const name of ["REDIS_URL", "KV_URL", "UPSTASH_KV_URL", "UPSTASH_REDIS_URL"]) {
    if (/^rediss?:\/\//.test(env[name] || "")) return { url: env[name], source: name };
  }
  for (const [name, value] of Object.entries(env)) {
    if (/^rediss?:\/\//.test(value || "")) return { url: value, source: name };
  }
  if (!ON_VERCEL) return { url: "redis://127.0.0.1:6379", source: "local default" };
  return { url: null, source: null };
}
export const redisTarget = findRedis();

// Cloudflare's official test keys: the widget always passes. Used only when
// running locally without real keys. https://developers.cloudflare.com/turnstile/troubleshooting/testing/
const TEST_SITE_KEY = "1x00000000000000000000AA";
const TEST_SECRET_KEY = "1x0000000000000000000000000000000AA";

export const config = {
  keyPrefix: env.KEY_PREFIX || "lg:",

  // Chat rules
  minStayMs: num("MIN_STAY_MS", 15_000),
  maxMsgLen: num("MAX_MSG_LEN", 1000),
  rematchCooldownMs: num("REMATCH_COOLDOWN_MS", 20_000),

  // A session counts as gone when its heartbeat is this old. Long enough to
  // survive Vercel's time-limit reconnect, a phone switching networks, or a
  // quick switch to another app.
  aliveWindowMs: num("ALIVE_WINDOW_MS", 60_000),
  // After this long without a heartbeat, the partner is told "connection
  // dropped, waiting for them" (the chat stays open until aliveWindowMs).
  awayAfterMs: 15_000,
  // One heartbeat per server copy (not per person) every 10 s, to keep Redis
  // commands low: Upstash's free plan allows 500K a month.
  heartbeatMs: 10_000,

  // Per-connection limits: [max events, window ms]. Kept in the server's
  // memory for that one connection; nothing about the person is stored.
  limits: {
    msg: [num("RATE_MSG_MAX", 6), 3_000],
    typing: [20, 10_000],
    control: [12, 10_000], // find, cancel, skip, verify, resume
  },
  floodMax: 200, // events in 10 s that close the connection outright
  linkStrikes: 3, // link attempts that close the connection (a bot or modified page)

  // Allowed page origins, comma-separated. Empty = same host as the request.
  allowedOrigins: (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter(Boolean),

  // Bot check (Cloudflare Turnstile). Off until both keys are set in Vercel;
  // it turns on by itself after the next deploy. Locally it runs with
  // Cloudflare's test keys. TURNSTILE_DISABLED=1 forces it off.
  turnstileSiteKey: env.TURNSTILE_SITE_KEY || (ON_VERCEL ? "" : TEST_SITE_KEY),
  turnstileSecretKey: env.TURNSTILE_SECRET_KEY || (ON_VERCEL ? "" : TEST_SECRET_KEY),
};

export const turnstileOn = () =>
  env.TURNSTILE_DISABLED !== "1" && Boolean(config.turnstileSiteKey && config.turnstileSecretKey);
