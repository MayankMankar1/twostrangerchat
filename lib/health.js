// Setup check at /api/health: open it in a browser after deploying.
// Says whether Redis works and whether the bot check is on, without showing any
// secret values (only the names of the variables found).

import { redisTarget, ON_VERCEL, turnstileOn } from "./config.js";
import { redis } from "./store.js";

function explain(message) {
  const m = String(message);
  if (/WRONGPASS|NOAUTH|invalid password|AUTH/i.test(m)) return "Redis refused the password in the address.";
  if (/ENOTFOUND|EAI_AGAIN/.test(m)) return "The Redis host name in the address doesn't exist.";
  if (/ECONNREFUSED/.test(m)) return "Nothing is listening at the Redis address.";
  if (/timed out|ETIMEDOUT/i.test(m)) return "Redis didn't answer in time.";
  return "Redis returned an error: " + m.replace(/rediss?:\/\/\S+/g, "[address]").slice(0, 120);
}

export default async function health(req, res) {
  const out = {
    ok: false,
    onVercel: ON_VERCEL,
    redis: { connected: false, foundIn: redisTarget.source },
    botCheck: {
      on: turnstileOn(),
      siteKeySet: Boolean(process.env.TURNSTILE_SITE_KEY),
      secretKeySet: Boolean(process.env.TURNSTILE_SECRET_KEY),
    },
  };

  if (!redisTarget.url) {
    const names = Object.keys(process.env).filter((n) => /REDIS|KV_|UPSTASH/i.test(n) && process.env[n]);
    out.redis.problem = names.length
      ? "No redis:// address found. These variables exist but none holds a redis:// address: " + names.join(", ")
      : "No Redis is connected to this project. Add one under Storage, then redeploy.";
  } else {
    try {
      const pong = await Promise.race([
        redis().ping(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), 5000)),
      ]);
      out.redis.connected = pong === "PONG";
    } catch (e) {
      out.redis.problem = explain(e.message);
    }
  }

  if (out.botCheck.siteKeySet !== out.botCheck.secretKeySet) {
    out.botCheck.problem = "Only one Turnstile key is set. Set both TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY, then redeploy.";
  } else if (!out.botCheck.on) {
    out.botCheck.note = "Off. Add both Turnstile keys in Vercel and redeploy to turn it on.";
  }
  out.ok = out.redis.connected && !out.botCheck.problem;

  res.writeHead(out.ok ? 200 : 503, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(out, null, 2));
}
