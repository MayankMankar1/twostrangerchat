# linger

Anonymous one-to-one text chat with a stranger. Neither person can skip for
the first 15 seconds of a chat. The server enforces this, so changing the
page's code won't get around it.

Built for Vercel: the chat runs as a Vercel Function using WebSockets, and
all shared state lives in Redis so it works across Vercel's function
instances.

## Deploy to Vercel

1. **Put the code on GitHub.** Push this folder to a new repository.
2. **Import it in Vercel.** Add New → Project → pick the repo.
   Framework preset: **Other**. Leave the build command empty;
   `vercel.json` already serves `public/` and sets everything else.
3. **Add Redis.** In the project: Storage → Marketplace → **Upstash Redis**
   (free tier is enough to start) → connect it to the project. This sets
   `REDIS_URL` or `KV_URL`; the app reads either.
4. **Create the bot check.** Cloudflare dashboard → Turnstile → Add widget.
   Hostnames: your domain and `your-project.vercel.app`. Copy the two keys.
5. **Set environment variables** (Project → Settings → Environment Variables):

   | Name | Value |
   |---|---|
   | `TURNSTILE_SITE_KEY` | Site key from step 4 |
   | `TURNSTILE_SECRET_KEY` | Secret key from step 4 |
   | `ADMIN_TOKEN` | A long random string (for viewing reports) |
   | `IP_HASH_SECRET` | Another long random string |

   Make a random string with:
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
6. **Deploy.** Then open the site, tick 18+, and chat with yourself in two
   browsers.
7. If you change a limit in `lib/config.js`, update `public/terms.html` and
   `public/privacy.html` to match.

## Links are blocked

`public/linkcheck.js` is shared by the page and the server:

- **The page** refuses to send a message with a link and keeps the text so
  the person can edit it. Normal visitors never hit the server's block.
- **The server** checks every message again and never delivers one with a
  link. A link reaching the server means a bot or a modified page, so
  3 attempts from one IP within 10 minutes block it for 1 hour
  (`LINK_STRIKES`, `LINK_BAN_SECONDS`).

It catches http/www links, bare domains (example.com), t.me/wa.me links,
IP addresses, full-width letters, hidden characters, and spelled-out dots
("example dot com", "example [.] com"). It leaves out domain endings that are
everyday words (.in, .me, .to, .so, .is...) unless written with www or a
path, so "ok.so" isn't blocked. Someone can still spell a link out in words;
the Report button covers that. Run `node test/linkcheck.test.js` after
changing it.

Without the Turnstile keys the site refuses to start chats ("The bot check
isn't set up on this site yet") instead of running unprotected. To run without
it on purpose, set `TURNSTILE_DISABLED=1`.

### Vercel limits to know

- **5-minute connections on Hobby.** Vercel closes a WebSocket when the
  function hits its time limit (300 s on Hobby). The page reconnects at once
  and the chat carries on; messages sent in that moment are kept in Redis and
  delivered. On Pro you can raise `maxDuration` in `vercel.json` to 800.
- **WebSockets on Vercel are new.** Vercel's docs call them public beta in
  places. If they change, `lib/chat.js` is the only file that talks to them.
- **Hobby is for non-commercial use** under Vercel's terms. Move to Pro if
  the site makes money.
- **Extra protection:** in Vercel → Firewall you can add a rate-limit rule
  on `/api/ws` on top of the app's own limits.

## See reports

Every report is saved for 30 days. With your `ADMIN_TOKEN`:

```powershell
Invoke-RestMethod https://YOUR-DOMAIN/api/reports -Headers @{ Authorization = "Bearer YOUR_ADMIN_TOKEN" }
```

Each report has the reason, time, the reported person's last few messages and
hashed IPs (never the raw address). To lift a ban early:

```powershell
Invoke-RestMethod https://YOUR-DOMAIN/api/reports -Method Post -Headers @{ Authorization = "Bearer YOUR_ADMIN_TOKEN" } -ContentType "application/json" -Body '{"unban":"<reportedIp from the list>"}'
```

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

Starts two copies of the server on one Redis (database 9, keys prefixed
`lgtest:`), the way Vercel runs several instances, and checks 20 things: the
lock, messages and resume across instances, origin and header checks, the
human check, rate and connection limits, reports, bans, and a stranger who
disappears. Takes about a minute.

## How it's laid out

| Path | What it is |
|---|---|
| `api/ws.js` | Vercel Function: the WebSocket at `/api/ws` |
| `api/reports.js` | Vercel Function: admin reports at `/api/reports` |
| `lib/chat.js` | Chat server: sessions, matching, lock, limits, reports |
| `lib/store.js` | Redis: queue, pairs, mailboxes, atomic scripts |
| `lib/config.js` | Every setting, each overridable by an environment variable |
| `lib/reports.js` | The reports endpoint |
| `public/` | The page, Terms and Privacy |
| `dev-server.js` | Local server that mimics Vercel |
| `vercel.json` | Static folder, function time limit, security headers |
| `test/run.js` | End-to-end test |

## Settings

All in `lib/config.js`; set any of these as environment variables.

| Name | Default | What it does |
|---|---|---|
| `MIN_STAY_MS` | 15000 | Time before anyone can skip |
| `MAX_MSG_LEN` | 1000 | Longest message, in characters |
| `RATE_MSG_MAX` | 6 | Messages per person every 3 s |
| `REMATCH_COOLDOWN_MS` | 20000 | Wait before two people who parted can meet again |
| `MAX_CONN_PER_IP` | 10 | Open connections per IP (kept loose for shared mobile IPs) |
| `MAX_NEW_CONN_PER_IP_PER_MIN` | 30 | New connections per IP per minute |
| `MAX_FINDS_PER_IP_PER_MIN` | 40 | New chats per IP per minute |
| `REPORTS_TO_BAN` | 3 | Reports from different people (in 24 h) that trigger a ban |
| `BAN_SECONDS` | 86400 | Ban length |
| `ALLOWED_ORIGINS` | same host | Comma-separated page origins allowed to connect |
