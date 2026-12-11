# linger

Anonymous one-to-one text chat with a stranger. Neither person can skip for
the first 15 seconds of a chat. The server enforces this, so changing the
page's code won't get around it.

**Stores nothing about people.** No accounts, no IP addresses, no chat
history, no reports. Messages pass through the server to the other person
and are never saved.

Built for Vercel: the chat runs as a Vercel Function using WebSockets.
Vercel runs several copies of that function, so the copies share a small
Redis database as working memory: who is waiting, who is paired, and a
message on its way to someone on another copy. Each entry is keyed by a
random session ID and is cleared within about a minute of the person leaving.

## Deploy to Vercel

1. **Import the repo in Vercel** (Add New → Project). Framework preset:
   **Other**, no build command; `vercel.json` sets the rest.
2. **Connect Redis.** In the project: Storage → Create Database →
   **Upstash for Redis** (free plan is enough) → Connect to this project,
   for all environments. Vercel adds the Redis address as an environment
   variable; the app finds it under any name (`REDIS_URL`, `KV_URL`, ...).
3. **Redeploy.** Environment variables only apply to new deployments:
   Deployments → latest → ⋯ → Redeploy.
4. **Check the setup** at `https://YOUR-SITE/api/health`. It says whether
   Redis answers and whether the bot check is on, without showing any
   secret values. `"ok": true` means chats work.

### Turning on the bot check (optional, recommended)

The bot check (Cloudflare Turnstile) is **off until you add its keys**.
Without it, bots can get into chats; link blocking still stops them from
delivering links. To turn it on:

1. Cloudflare dashboard → Turnstile → Add widget. Hostnames: your domain
   and `your-project.vercel.app`.
2. In Vercel set `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`
   (Settings → Environment Variables), then redeploy.
3. `/api/health` then shows `"on": true` under `botCheck`.

`TURNSTILE_DISABLED=1` keeps it off even with keys set.

### Vercel limits to know

- **5-minute connections on Hobby.** Vercel closes a WebSocket when the
  function hits its time limit (300 s on Hobby). The page reconnects at once
  and the chat carries on. On Pro you can raise `maxDuration` in
  `vercel.json` to 800.
- **WebSockets on Vercel are new.** Parts of Vercel's docs call them public
  beta. `lib/chat.js` is the only file that depends on them.
- **Hobby is for non-commercial use** under Vercel's terms.
- **Extra protection:** Vercel → Firewall can add a rate-limit rule on
  `/api/ws`. The app itself keeps no per-IP limits, since it never reads IPs.

## See the real number of people online

The header on the site shows "100+ online" until more than 100 people are
connected. To see the real numbers:

1. In Vercel → Settings → Environment Variables, add `STATS_TOKEN` with a
   long random string, e.g. from
   `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`.
2. Redeploy.
3. Open `https://YOUR-SITE/api/stats?token=YOUR_STATS_TOKEN` and bookmark it.

It shows how many people have the site open, how many are waiting, and how
many chats are going on. Only counts, nothing about anyone. Without
`STATS_TOKEN` the page doesn't exist. Keep the link private: anyone with it
can see the numbers (nothing else).

## Links are blocked

`public/linkcheck.js` is shared by the page and the server:

- **The page** refuses to send a message with a link and keeps the text so
  the person can edit it.
- **The server** checks every message again and never delivers one with a
  link. A link reaching the server means a bot or a modified page, so the
  3rd attempt closes that connection. Nothing is remembered afterwards.

It catches http/www links, bare domains (example.com), t.me/wa.me links,
IP addresses, full-width letters, hidden characters, and spelled-out dots
("example dot com", "example [.] com"). Domain endings that are everyday
words (.in, .me, .to, .so, .is...) count only with www or a path, so "ok.so"
isn't blocked. A link fully spelled out in words still gets through. Run
`node test/linkcheck.test.js` after changing it.

## Run it locally

Needs Node 20+ and Redis (default `redis://127.0.0.1:6379`, or set `REDIS_URL`).

```
npm install
npm run dev
```

Open http://localhost:3000 in two tabs. Locally the bot check uses
Cloudflare's test keys, which always pass.

## Test

```
npm test
```

Runs the link-checker cases, then starts two copies of the server on one
Redis (database 9, keys prefixed `lgtest:`), the way Vercel runs several
instances. It checks the lock, messages and resume across copies, origin and
header checks, the human check, limits, link blocking, that Redis holds no
messages or IPs, the setup check, and a stranger who disappears. Takes
about a minute.

## How it's laid out

| Path | What it is |
|---|---|
| `api/ws.js` | Vercel Function: the WebSocket at `/api/ws` |
| `api/health.js` | Vercel Function: setup check at `/api/health` |
| `api/stats.js` | Vercel Function: private live numbers at `/api/stats` |
| `lib/chat.js` | Chat server: sessions, matching, lock, limits, links |
| `lib/store.js` | Redis working memory: queue, pairs, mailboxes |
| `lib/config.js` | Every setting, and finding the Redis address |
| `lib/health.js` | The setup check |
| `lib/stats.js` | The private stats page |
| `public/` | The page, link checker, Terms and Privacy |
| `dev-server.js` | Local server that mimics Vercel |
| `vercel.json` | Static folder, function time limit, security headers |
| `test/` | Link-checker cases and the end-to-end test |

## Settings

All in `lib/config.js`; set any of these as environment variables.

| Name | Default | What it does |
|---|---|---|
| `MIN_STAY_MS` | 15000 | Time before anyone can skip |
| `MAX_MSG_LEN` | 1000 | Longest message, in characters |
| `RATE_MSG_MAX` | 6 | Messages per person every 3 s |
| `REMATCH_COOLDOWN_MS` | 20000 | Wait before two people who parted can meet again |
| `ALLOWED_ORIGINS` | same host | Comma-separated page origins allowed to connect |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | none | Cloudflare Turnstile keys; the bot check is off until both are set |
