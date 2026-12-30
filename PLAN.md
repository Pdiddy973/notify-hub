# Discord Notification Hub: Build Plan

Parts marked **not built** are open tasks in section 14 or ideas in `TODO.md`. Everything else describes the hub as it is.

## 1. Overview

The hub is one self-hosted Node service that receives every webhook from your homelab, standardizes it, and posts it to the right Discord channel through a bot, all managed from a live web UI.

**Goals**

- One webhook endpoint family for all services, instead of many Discord webhook URLs.
- Every message formatted the same way (color by severity, source icon, timestamp).
- Everything configured in the UI: Discord connection, sources, routing, formatting.
- A searchable log showing the raw incoming payload, the formatted message, and any error.
- Room to add bot slash commands later without a rewrite.

**Also in scope:** new services added as a single adapter file you write (or have Claude write), and automatic updates from GitHub releases with a backup first and rollback if something breaks. Every source gets its own automatically generated token, and requests with a wrong token are discarded and logged.

**Sources to support at launch:** Sonarr, Radarr, Prowlarr, Plex, SABnzbd, Proxmox, Uptime Kuma, and health-check scripts running on your VMs.

## 2. Scope

Version 1 covers receiving, normalizing, routing, logging, and managing everything from the UI; bot commands and advanced alerting come later.

| Area | In v1 | Later |
| --- | --- | --- |
| Ingest | Per-source webhook URLs with auto-generated tokens, wrong tokens discarded and logged, JSON and multipart | None planned |
| Normalize | Adapter files (built-in and your own), hot-reloaded | None planned |
| Deliver | Bot posts embeds to channels, queue with retries | Threads per source, message edits |
| Routing | Source to channel or saved Discord webhook, filters by event type and severity | Time-based rules, quiet hours |
| Web UI | Log, live feed, sources, routing, formatting, settings | None planned |
| Bot | Posting only | Slash commands such as /mute and /status |
| Alerts | Error log, failed-delivery resend, self-checks, and an alert when a source goes silent | Deduplication, grouping |
| Ops | Release tarball, install script, health endpoint, backup export, GitHub update checks with one-click or automatic apply | Metrics endpoint, signed releases |

**Out of scope:** library statistics, any inbound Discord-to-service control, destinations other than Discord, acknowledging and escalating alerts, several users, several Discord servers, sharing adapters from the UI, access from outside the LAN, Proxmox snapshots before updates, and an endpoint for Discord-format payloads.

## 3. Architecture

One service receives, standardizes, and delivers every message, and the web UI manages it all against the same SQLite database.

Services post to Ingest, which saves the raw request first; adapters, router, and queue run behind it, and the bot is the only part that talks to Discord. The web UI reads and writes the same database.

## 4. Tech stack

Everything is TypeScript on Node 22 LTS, shipped as a release tarball that runs under systemd in an LXC, so one language covers the receiver, bot, and UI.

| Layer | Choice | Why |
| --- | --- | --- |
| Language | TypeScript, Node 22 | You already use Node; types protect the adapters |
| HTTP server | Fastify | Fast, schema validation |
| Discord | discord.js v14 | Standard bot library, slash commands ready later |
| Database | SQLite via better-sqlite3 | One file, no extra service, plenty for this volume |
| Query layer | Drizzle ORM with migrations | Typed queries, simple migration files |
| Queue | SQLite-backed table with a worker loop | Survives restarts, no Redis needed |
| Web UI | React, Vite, Tailwind, TanStack Query | Live forms and tables; built to static files Fastify serves |
| Live updates | Server-sent events | Simpler than WebSockets for a one-way feed |
| Validation | Zod | Shared schemas between API and UI |
| Secrets | AES-256-GCM, key from environment | Bot token and source tokens encrypted at rest |
| Tests | Vitest, plus fixture payloads per source | Adapters tested against real captured JSON |
| Logging | pino | Structured app logs, separate from message logs |

**Added:** adapter files load with esbuild and run in worker threads; the hub updates itself with help from a small launcher shell script; release builds run in GitHub Actions and attach a tarball and checksum to each GitHub release.

**Repository layout:** a single repo with `server/` and `web/` packages in an npm workspace.

## 5. Data model

SQLite tables hold all configuration and history, so the UI is the only place settings live.

| Table | Purpose | Key fields |
| --- | --- | --- |
| settings | Key-value app settings | key, value, encrypted flag (bot token, guild id, retention days) |
| sources | One row per connected service | id, name, type, encrypted token, previous token and its expiry, enabled, minimum severity, adapter config JSON, embed style JSON |
| channels | Cached Discord channels from the bot | id, guild id, name, type, last synced |
| routes | Rules that pick a destination | id, source id, priority, match conditions JSON, channel id, enabled |
| messages | One row per received webhook | id, source id, received at, headers, raw payload, raw content type, status |
| deliveries | One row per send attempt | id, message id, channel id, formatted embed JSON, attempt, status, error, discord message id, sent at |
| samples | Saved payloads used as adapter fixtures | id, source id, payload, label |

**Other tables:** `adapters` (id, file path, version, load status, last error, approved permissions), `updates` (the history of updates, rollbacks, restores, and compactions, see section 18.1), `mutes`, `states` and `posted_states` (section 7), `sessions`, `address_blocks`, `discard_counts`, and `discarded` (first seen, last seen, repeat count, client address, source tried, reason, user agent, method, content type, content length, token hint).

`health_events` (check name, status, started at, resolved at, detail) holds failures of the self-checks. `heartbeats` holds when a source, and each check it reports on, last sent something. `samples`, for saving a received payload as a sample, is not used yet.

**Statuses for messages:** received, normalized, queued, delivered, failed, unrouted, dropped, muted, unchanged.

**Notes**

- Raw payloads are stored after secret redaction, so API keys inside payloads never persist.
- Messages and deliveries are pruned by the retention setting, and discarded entries by their own shorter one (default 7 days); sources, routes, and settings are never pruned.
- Schema changes ship as numbered Drizzle migrations that run at startup.

## 6. Standard message format

Every adapter outputs one internal shape, and one renderer turns it into a Discord embed, which is what keeps all messages looking alike.

```json
{
  "source": "sonarr-main",
  "event": "download",
  "severity": "success",
  "title": "Episode downloaded",
  "body": "Show Name S02E05 - Episode Title",
  "fields": [
    { "name": "Quality", "value": "WEBDL-1080p", "inline": true },
    { "name": "Indexer", "value": "NZBgeek", "inline": true }
  ],
  "url": "https://sonarr.local/series/show-name",
  "imageUrl": "https://.../poster.jpg",
  "timestamp": "2026-10-09T16:20:00Z"
}
```

**Optional field:** `key` identifies what a message is about (for example host plus check) so the hub can track state changes; adapters set it when it applies, as described in section 7.

**Severity to color**

| Severity | Meaning | Color |
| --- | --- | --- |
| info | Neutral updates | Blue |
| success | Completed or healthy | Green |
| warning | Needs attention soon | Amber |
| error | Failed or down | Red |
| debug | Verbose or test | Grey |

**Embed template**

- Author line: source icon and source name.
- Title and URL from the standard message; description is the body.
- Up to 25 fields (Discord's limit), inline where marked.
- Thumbnail or image when provided.
- Footer: event type; timestamp is the received time.
- Limits enforced by the renderer: title 256, description 4096, 25 fields, 6000 total characters; overflow is truncated with an ellipsis and the full text stays in the log.

Per-source style overrides are stored on the source and previewed live in the UI: color map, icon, and a layout (one color in place of the color map, which parts and fields to show, field order, names, and width, image size, title template). A layout applies to every event, and one event can have its own. The renderer is in `shared/`, so the preview and the bot use the same code. Adapter errors ignore layouts.

## 7. Sources and adapters

An adapter is a small module that takes one raw request and returns zero or more standard messages; each service gets its own, and you add your own as a single file.

| Source | How it sends | Payload | Adapter notes |
| --- | --- | --- | --- |
| Sonarr | Settings, Connect, Webhook | JSON | Map grab, import, upgrade, rename, health, and test events; show series, episode, quality |
| Radarr | Settings, Connect, Webhook | JSON | Same pattern as Sonarr with movie fields |
| Prowlarr | Settings, Connect, Webhook | JSON | Health and application-update events; indexer status |
| Uptime Kuma | Settings, Notifications, Webhook | JSON from a custom body | Map up, down, pending, and maintenance statuses; show monitor name, URL, message, and ping |
| Plex | Webhooks (you have Plex Pass) | Multipart form with a JSON `payload` field | Parse the form, handle play, stop, new library item; ignore the thumbnail upload; posters come from the admin's Radarr and Sonarr, with an approved `fetch` permission for the addresses in the source's options |
| Jellyfin | Webhook plugin, Generic destination with Send All Properties | JSON of every value the plugin has | Event per notification type; quotes the plugin escapes are restored; posters from Radarr and Sonarr as for Plex |
| SABnzbd | Config, Notifications, Apprise with a `json://` URL | JSON (title, message, type) | Severity from the Apprise type; the event is named after the title |
| Proxmox | Notification target of type webhook | Templated body you define | Provide a recommended body template to paste into Proxmox; map severity |
| Kometa | `webhooks` section of `config.yml` | JSON | Map run start and end, error, version, changes, and delete; list the items added and removed; ignore images sent as base64 |
| Health-check script | `curl` POST from the script | Fixed JSON contract | Built-in adapter plus a ready-made example script for VMs and anything without a built-in adapter (see below) |
| Anything else | Any JSON POST | Any | Your own adapter file |

**Adapter interface**

- Required: `id`, `name`, `parse`, `samples`, and either `normalize` or `map`.
- Optional: `version`, `config`, `style`, `help`, `snippets`, `permissions`, `onlyChanges`.
- `normalize({ body, headers, config })` returns an array of standard messages; an empty array means the event is ignored on purpose.
- Adapters never handle tokens: ingest checks the source's token first, and a request with a wrong token never reaches an adapter (see section 8).

**Adapter files (one file per service, written by you)**

Each adapter is one file in the adapters folder, and built-in adapters use the same format, so yours are first-class. The hub loads every file on start, reloads it when it changes, and shows its status in the UI.

```js
// adapters/my-service.js
export default {
  id: 'my-service',
  name: 'My Service',
  version: 1,
  // fields the UI asks for when adding a source of this type
  config: {
    baseUrl: { type: 'string', label: 'Service URL' },
    pingOnError: { type: 'boolean', label: 'Ping on errors', default: false },
  },
  // default look, overridable per source in the UI
  style: { icon: 'https://example.com/icon.png', colors: { error: '#e74c3c' } },
  // body format: json, form, or text
  parse: 'json',
  // turn one request into standard messages
  normalize({ body, headers, config }) {
    return [{
      event: body.event,
      severity: body.ok ? 'success' : 'error',
      title: body.title,
      body: body.message,
      url: config.baseUrl,
    }];
  },
  // example payloads used by tests and the UI test button
  samples: [{ name: 'ok', body: { event: 'check', ok: true, title: 'All good', message: 'Check passed' } }],
  // setup text shown on the source page
  help: 'Add this URL as a webhook in My Service settings.',
};
```

For simple services, a declarative `map` can replace `normalize`, for example `map: { title: '{{body.event}} on {{body.host}}', severity: { from: 'body.status', values: { up: 'success', down: 'error' } } }`.

**How it works**

- **Where files live:** `/var/lib/notify-hub/adapters` in the data folder, so you edit them in VS Code and updates never overwrite them. A file with the same `id` as a built-in overrides it.
- **Creating one:** copy `_template.js` in the folder to a new name and change the fields. A New adapter button that does this is not built.
- **Configuration:** the file declares defaults and the config fields; the values for each source (URLs, options, secrets) are entered in the UI and stored in the database.
- **Validation:** each file is checked against a schema on load; syntax errors, bad shapes, and thrown errors show on the Adapters page with the line number, and the last working version keeps running.
- **Testing:** the hub runs every `samples` entry through `normalize` and shows the resulting embed. A button that saves the last received payload as a new sample is not built.
- **Isolation:** adapters run in a worker thread with a time limit and receive only the request data, never the database or secrets. This is not a hard sandbox, so only mount a folder you control. An adapter that needs network access, for example to look up a poster, must declare `permissions: ['fetch']`, and you approve it in the UI.
- **Writing them with Claude:** paste a real payload and ask for an adapter following `README.md` and `_template.js`; save the payload under `samples` first so the result is tested straight away.

**Template file**

`adapters/_template.js` is a fully commented starting point, shipped in the repo and the image, and copied into `/var/lib/notify-hub/adapters` on first run. Files starting with an underscore are never loaded as adapters.

- Covers every field: `id`, `name`, `version`, `config`, `style`, `parse`, `normalize`, `samples`, `help`, and `permissions`.
- Includes the declarative `map` alternative, commented out, for simple services.
- Has one working sample, so the copy passes validation and shows a test embed straight away.
- Comments stay short and only say what each field does.
- Copy it by hand, then change `id`, `name`, and `normalize`.
- `README.md` (Adapters section) explains each field in one line and lists the standard message fields and severities.

**Uptime Kuma adapter**

Uptime Kuma sends one webhook per status change, so the built-in `uptime-kuma` adapter turns each one into a single message.

- In Uptime Kuma, open Settings, Notifications, add a notification of type Webhook, paste the source URL from the hub, and use the custom body and the `Content-Type` header given on the source page.
- Heartbeat status maps to severity: up is success, down is error, pending is warning, maintenance is info.
- The message shows the monitor name, URL, status message, and ping time; with Only post when the status changes on (off by default), a recovery also shows how long the monitor was down.
- Turn on Apply on all existing monitors so every monitor reports through the one source.
- As with every adapter, a real payload from your install is saved as a fixture before the mapping is written.

**Health-check script and contract**

For any service without a built-in adapter, a small script runs checks and POSTs the results in one fixed format, so no new adapter is needed. The built-in `health-check` adapter accepts that format, and the example script sends it.

| Field | Required | Meaning |
| --- | --- | --- |
| `host` | Yes | Machine name, used as the title prefix |
| `check` | Yes | Check name, such as `disk /` or `plex` |
| `status` | Yes | `ok`, `warn`, or `fail` |
| `message` | No | One line of detail |
| `value` | No | A number such as a percentage or milliseconds |
| `unit` | No | Unit for the value |
| `details` | No | Object of extra name and value pairs, shown as embed fields |

Status maps to severity: ok is success (green), warn is warning (amber), fail is error (red). The title reads `host · check`.

**State tracking:** an adapter that declares `onlyChanges` returns a `key` naming what a message is about (the health-check adapter uses host plus check). With Only post when the status changes on, the default for health checks, the hub posts the first result and then only changes of severity, with the time spent in the previous state. Each channel is compared with the state it last showed, so a failure held back by a mute, or refused by Discord, is posted with the next report. A channel whose rules leave out a change forgets its state, so the next failure is news again. A repeat-reminder interval can be set per source. States live in the `states` and `posted_states` tables.

**Heartbeats:** a source can have a heartbeat time. When nothing arrives for that long, the alert channel gets one error, and one message when the source is back. A source that posts only status changes is also watched per `key`, so one silent machine among several is noticed; a key that stays silent for a week is forgotten, and at most 200 keys per source are watched. A key is late when the source as a whole sent something that long after it, so an outage of everything is one alert. A mute of the source holds these messages back until it ends. The time the hub itself was down does not count, and neither do test messages. The code is in `server/src/core/heartbeats.ts`.

**Example script:** `scripts/notify-check.sh` checks disks, HTTP endpoints, and systemd units, and calls `report` for each result.

- Needs `bash`, `curl`, and `jq`.
- The Sources page for a health-check source shows this script with that source's URL and token already filled in, plus a copy button.
- To add a check, write a function that calls `report`, then list it at the bottom.
- Run it every 5 minutes from cron (`*/5 * * * * /opt/notify-check.sh`) or a systemd timer.
- To send a single message from any other script:

```bash
curl -fsS -X POST "$HUB_URL" -H 'Content-Type: application/json' \
  -d '{"host":"nas","check":"backup","status":"ok","message":"Backup finished"}'
```

**Rule for every adapter:** capture a real payload first, save it as a fixture, and write the test before the mapping. Never build from documentation alone.

## 8. HTTP API and endpoints

Senders only ever touch the ingest endpoint on port 8080, and everything except ingest and health requires a login.

**Ingest (called by your services)**

| Method and path | Purpose |
| --- | --- |
| `POST /hook/:sourceId/:token` | Receive a webhook for a source; returns 202 fast, work happens in the queue |
| `POST /hook/:sourceId` | The same, with the token in an `X-Hub-Token` header |
| `GET /health` | Liveness and Discord connection status, no auth |

**Admin API (used by the web UI)**

| Resource | Endpoints |
| --- | --- |
| Setup and session | `POST /api/setup/account`, `POST /api/setup/finish`, `GET /api/session`, `POST /api/login`, `POST /api/logout` |
| Discord | `GET/PUT /api/discord` (token, guild), `POST /api/discord/verify`, `POST /api/discord/sync-channels`, `GET /api/channels` |
| Dashboard | `GET /api/dashboard` |
| Self-checks | `GET /api/health`, `POST /api/health/run` |
| Sources | `GET/POST /api/sources`, `GET/PATCH/DELETE /api/sources/:id`, `POST /api/sources/:id/url`, `/rotate-token`, `/test`, `/preview` (how another type reads recent messages), and `/test-connection` (tries the address and key of an app), `GET/PUT /api/sources/:id/style` |
| Routes | `GET/POST /api/routes`, `PATCH/DELETE /api/routes/:id`, `PUT /api/routes/order`, `POST /api/routes/preview`, `PUT /api/sources/:id/routes` (all rules of one source) |
| Mutes | `GET/POST /api/mutes`, `DELETE /api/mutes/:id` |
| Messages | `GET /api/messages` (filters, paging), `GET /api/messages/:id`, `POST /api/messages/:id/resend` |
| Live feed | `GET /api/stream` (server-sent events) |
| Adapters | `GET /api/adapters`, `PUT /api/adapters/:id/permissions`, `POST /api/adapters/:id/run-samples` |
| Discarded | `GET/DELETE /api/discarded`, `GET/PUT /api/discarded/settings`, `POST /api/discarded/unblock` |
| Settings | `GET/PUT /api/settings`, `PUT /api/settings/password`, `GET /api/export`, `POST /api/import/preview`, `POST /api/import` |
| Updates and backups | Listed in sections 18.1 and 18.2 |

**Rules**

- Ingest always returns quickly: 202 when stored, 404 for a wrong token or unknown source (the same response, so nothing can be probed), 413 for oversize bodies, 429 for a temporarily blocked address or a source over its limit.
- Body size limit of 1 MB by default, configurable.
- Every request body is validated with Zod; invalid admin requests return structured errors the UI can show.

**Tokens and the discarded log**

Every source has its own token, so one leaked or mistyped token only affects that source.

- **Generation:** when you add a source by choosing an adapter, the hub creates a 256-bit random token automatically, builds the full webhook URL, and shows it with a Copy button and the adapter's setup instructions. You never type or invent a token. The New adapter flow ends with the same step, so a new adapter file gets a ready-to-use source and URL.
- **Where it goes:** in the URL path (`/hook/:sourceId/:token`), or in an `X-Hub-Token` header for services that can set headers but not long URLs; either one is enough.
- **Check order:** the token is checked first, before the body is read, parsed, or stored. A request with a wrong or missing token never reaches an adapter, the queue, or the messages table.
- **Discard:** the sender gets a generic 404, identical to the response for an unknown source, so nothing can be probed. The request is recorded in the discarded log and nowhere else.
- **Discarded log:** one row per sender and reason, with a repeat count so a misconfigured service does not flood the table. It keeps first and last seen times, client address, the source tried, the reason (wrong token, missing token, unknown source, disabled source, or too many messages), user agent, method, content type, and content length. It never stores the body, or the token that was sent beyond its first 4 characters and length, which helps spot a typo.
- **UI:** a Discarded page and a dashboard counter list the entries, with filters, a Clear button, and a link to the source that was tried. Retention is its own setting (default 7 days) with a row cap.
- **Protection:** an address that sends more than a set number of bad requests in 10 minutes (default 20) is blocked for a while and answered with 429 without further logging. Both numbers are settings, and your LAN ranges can be exempted. An optional alert posts to the alert channel when discards spike (default 50 in 10 minutes).
- **Rotation:** Rotate token creates a new token and keeps the old one valid for 10 minutes, so you can update the sender without losing messages.
- **Storage:** tokens are stored encrypted, so the URL can be shown again, and compared in constant time.

## 9. Web UI

The UI is the control plane: its pages cover setup, daily monitoring, and every setting, and the log updates live without a refresh.

| Page | What it does |
| --- | --- |
| First-run setup | Create the admin account, paste the bot token, pick the Discord server, sync channels |
| Dashboard | Messages per source today, failure count, queue depth, bot connection status, last message per source, discarded requests today |
| Live log | Streaming table of messages with source, event, destination, status, and time; filters for source, status, severity, and text search |
| Message detail | Tabs for raw payload (headers and body), normalized message, rendered Discord embed preview, delivery attempts and errors, and a resend button |
| Sources | Add a source by choosing a type; generates a token automatically and shows the full webhook URL, a copy button, setup instructions, test-send, enable toggle, rotate token |
| Routing | Every source: rules for all sources, checked first, except one that takes every message, which is checked last. Exceptions: those of every source by field, severity, or text, also on the source's own page. Sources: a channel for each event the adapter declares or the hub has seen, and one for other events. The hub's own alerts are listed as Notify Hub (alerts); without a rule of their own they go to the alert channel, or the update channel for update news. Also the order of checking, the fallback channel, and a rule tester. Saved webhooks are offered after the channels |
| Formatting | Per-source colors, icon, title template, and fields (shown or hidden, order, name, width), for every event or one, a severity per event applied before routing, with a live embed preview; adapter-specific options come from the adapter file's config |
| Settings | A list of sections on the left and the chosen one on the right: General (webhook address, body size limit, retention days), Discord (connection, channels), Webhooks (Discord webhook URLs rules can send to, stored encrypted), Security (admin password, trusted proxies), Backups (with export and import), and Updates. Each form saves from one bar that shows while there are unsaved changes, and leaving a section with unsaved changes asks first |

**Three more pages:** Muted (every active mute), Adapters (a list on the left and the chosen one on the right: status and errors, samples run when it is opened, approve permissions), and Discarded (requests rejected for a wrong token or unknown source, with filters, a Clear button, and the retention and blocking settings).

**Behavior**

- Live updates use server-sent events; the log table prepends new rows and highlights failures.
- Errors always show where and why: adapter failed, no route matched, Discord rejected the message, rate limited, bot offline.
- The bot token is never shown after saving; source tokens are masked in lists, with Copy URL and Rotate actions.
- The layout works on a phone, since you will often check it from one.
- Dark mode by default, matching Discord.

## 10. Security

The hub holds your bot token and routing, so it is LAN-first, authenticates every admin action, and keeps secrets encrypted.

| Concern | Approach |
| --- | --- |
| Ingest authentication | Each source has a random token in its URL; stored encrypted and compared in constant time; wrong tokens are discarded and logged; rotatable from the UI with a 10-minute grace period |
| Admin login | Local admin account with an Argon2 password hash and a secure session cookie |
| LAN web UI | HTTPS with HTTP/2 and a self-signed certificate the hub makes on first start; plain HTTP serves only webhooks and health and redirects the rest; no HSTS, which would make the certificate warning impossible to pass |
| Reverse proxies | A Trusted proxies setting (addresses or ranges of at most /24 or /64, empty by default); only from those, and one hop deep, the hub reads `X-Forwarded-For`, `-Proto`, and `-Host` for the client address, HTTPS, and the same-origin check. A forwarded client that is not an IP is refused. Failed logins count per client (IPv6 per /64) and per proxy (20 in 10 minutes) |
| Secrets at rest | Bot token and any API keys encrypted with AES-256-GCM using a key from `APP_SECRET` in the environment |
| Payload redaction | Headers and fields whose name contains a term from a built-in list (such as authorization, apikey, token, password) or from the Masked fields setting are masked before storage; built-in terms cannot be removed; a value masked by the setting gets a short keyed code, the same for the same value, so states of two machines stay apart; the value of a name and value pair is masked by its name; in URLs inside a body or header, the login and query parameters with such names are masked too; JSON inside a text value and JSON that cannot be parsed are masked by field name as well |
| Request limits | Body size cap and a limit of webhooks per source per minute; a request timeout is not built |
| Discord token | Bot gets only the permissions it needs: view channel, send messages, embed links |
| Backups | Export file never contains secrets; an encrypted export is a possible later addition |

**Added for adapter files and updates**

- Adapter files run in worker threads with time limits and no access to secrets; network use needs your approval per adapter.
- The service runs as an unprivileged user and can write only to its own program and data folders; there is no Docker socket or other elevated access.
- Updates download only from your own repository's releases and are checked against a SHA-256 checksum.
- Every update takes a database backup first.

## 11. Reliability

No message is silently lost: every request is stored first, delivery is retried, and anything that cannot be delivered stays visible in the log.

| Topic | Design |
| --- | --- |
| Store first | The raw request is written to SQLite before the 202 response is sent |
| Queue | A worker reads queued deliveries in order; the queue survives restarts |
| Retries | Temporary errors (network, timeout, 408, 429, 5xx) are tried again after 2s, 10s, 1m, 5m, and 30m, then status failed. A refusal (other 4xx) fails at once. Later messages for the channel wait for the retry, which keeps their order. A nonce stops Discord posting a message twice when only its answer was lost |
| Discord rate limits | One send at a time per channel, up to four channels side by side; discord.js waits out `retry-after` |
| Bursts | A queue with per-channel pacing absorbs bursts; merging them into one embed is a later feature (grouping, item 3 in TODO.md) |
| Bot offline | Messages wait in the queue and send when the bot reconnects; status shown on the dashboard |
| Unrouted messages | Go to a configurable fallback channel, or are logged as unrouted if none is set |
| Adapter errors | Raw payload is kept; a plain-text fallback embed is sent so nothing is lost |
| Loop protection | A source may send 300 webhooks per minute (a setting; 0 is no limit) and ten times that per hour, close to what Discord takes per channel. More are answered 429 before the body is read, counted in the discarded log, and reported once to the alert channel |
| Retention | Hourly job deletes messages and deliveries older than the retention setting, in batches, keeping messages with a delivery still queued or sending; default 30 days |
| Database care | WAL mode, scheduled backups with `VACUUM INTO`, and compaction of the live database after backups (section 18.2) |
| Monitoring | `/health` endpoint, plus the self-checks and alerts below |

**Self-checks and alerts**

The hub tests itself every minute. The alert channel gets an error when something stops working, and a recovery message with the downtime when it works again.

| Check | How it is tested | Failure means |
| --- | --- | --- |
| Database | Write and read a test row | SQLite locked, disk full, or file damaged |
| Discord connection | The bot is connected | Bot offline, token revoked, or a Discord outage |
| Channel access | The bot is in the server, and can view, send, and embed links in every channel that a rule or setting uses, from what Discord last told it | A channel was deleted or permissions changed |
| Delivery queue | The first delivery in line changes within 5 minutes while the bot is connected | Worker stuck |
| Message processing | The first received webhook is processed within 5 minutes, the adapters load within 2 minutes, and the adapter worker answers | Pipeline or adapter worker stuck |
| Adapter files | Every adapter file loads and passes its samples | A broken or edited adapter file |

**Rules**

- A check must fail twice, at least 30 seconds apart, before alerting, so a single blip stays quiet. A changed reason is posted again.
- Failures are kept in `health_events`, so a restart does not repeat an alert.
- A restart or a reconnect is not a recovery: a stuck failure ends only when the item first in line has changed.
- Alerts about the database and the delivery queue go straight to Discord, not through either. An alert that could not be posted is tried again on the next run.
- A lost Discord connection cannot be posted while it lasts; the UI shows a red banner, and the recovery is posted with the downtime.
- If the whole hub is down, nothing inside it can announce that. An Uptime Kuma HTTP monitor on `/health` does, through its own path. `/health` also answers not ok while the bot is offline, so no second alert path is needed.
- `/health` returns only ok or not ok without a login; the dashboard shows each check.
- There is no canary message: it would add a stored message every minute, and the monitor on `/health` already covers the web server.

## 12. Deployment

The hub runs natively in a Proxmox LXC as a systemd service, installs with one command, and updates itself from GitHub releases.

**Create the LXC and install**

One command on the Proxmox host creates the container and installs the hub:

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Pdiddy973/notify-hub/main/scripts/create-lxc.sh)"
```

`scripts/create-lxc.sh` runs on the Proxmox host and does the following:

- Picks the next free container ID (or uses `CTID`) and downloads the Debian 12 template with `pveam` if it is missing.
- Creates an unprivileged container with 1 core, 512 MB RAM, a 4 GB disk, DHCP networking, and start on boot.
- Starts it, then runs `install.sh` inside it with `pct exec`.
- Prints the web address to open.

Defaults can be overridden with environment variables: `CTID`, `HOSTNAME`, `STORAGE`, `BRIDGE`, `CORES`, `MEMORY`, `DISK`.

The same thing by hand, for reference (adjust the template name to what `pveam list local` shows):

```bash
pct create 120 local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst \
  --hostname notify-hub --cores 1 --memory 512 --swap 256 \
  --rootfs local-lvm:4 --net0 name=eth0,bridge=vmbr0,ip=dhcp \
  --unprivileged 1 --onboot 1 --start 1
pct exec 120 -- bash -c "$(curl -fsSL https://raw.githubusercontent.com/Pdiddy973/notify-hub/main/scripts/install.sh)"
```

**Install script**

For an existing Debian or Ubuntu LXC, run this inside it as root:

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Pdiddy973/notify-hub/main/scripts/install.sh)"
```

`scripts/install.sh` does the following:

1. Checks it is running as root on Debian or Ubuntu, on amd64.
2. Installs `curl`, `jq`, `ca-certificates`, `unattended-upgrades`, and the pinned Node.js major version from NodeSource.
3. Creates the `notifyhub` user and the folders shown in the layout below.
4. Downloads the newest stable GitHub release that has a manifest, verifies its checksum, and extracts it to `releases/<version>`. When it replaces another release, it stops the service and copies the database to `hub.db.before-install` first.
5. Writes `/etc/notify-hub.env` with a generated `APP_SECRET`, readable only by root and the service.
6. Installs `launcher.sh` and the systemd unit, then enables and starts the service.
7. Prints the address to open to finish setup in the browser.

Running it again repairs the install; it never overwrites the data folder or `/etc/notify-hub.env`.

**systemd unit**

```ini
[Unit]
Description=Notify Hub
After=network-online.target
Wants=network-online.target

[Service]
User=notifyhub
EnvironmentFile=/etc/notify-hub.env
ExecStart=/opt/notify-hub/launcher.sh
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=/opt/notify-hub /var/lib/notify-hub

[Install]
WantedBy=multi-user.target
```

**Environment variables:** `APP_SECRET` (generated by the installer), `PORT` (default 8080, LAN listener for webhooks and health), `HTTPS_PORT` (default 8443, LAN web UI over HTTPS; 0 serves the UI on `PORT` over plain HTTP), `DATA_DIR` (default `/var/lib/notify-hub`), `LOG_LEVEL`. `launcher.sh` also sets `NOTIFY_HUB_LAUNCHER` to its own version; it is not set by the admin.

**Listeners**

| Listener | Address | Serves |
| --- | --- | --- |
| LAN HTTPS | `0.0.0.0:8443` (`HTTPS_PORT`) | Everything over HTTPS and HTTP/2, with a self-signed certificate from `DATA_DIR/tls` |
| LAN | `0.0.0.0:8080` (`PORT`) | Ingest and health over plain HTTP, and everything a reverse proxy sends (`X-Forwarded-For` or `Forwarded`); every other request redirects to HTTPS. Everything when HTTPS is off |

- The hub is for the LAN: it needs no port forwarding and no public IP.
- Cookies are Secure and SameSite when served over HTTPS.
- The hub sends a keep-alive comment on the event stream every 15 seconds, so a reverse proxy does not close an idle stream.

**Logs, updates, and backups**

- Logs: `journalctl -u notify-hub -f`; status: `systemctl status notify-hub`.
- Updates: the hub updates itself from GitHub releases (section 18); migrations run automatically on start.
- Backups: a nightly Proxmox backup of the whole LXC, plus the hub's own database backups in `/var/lib/notify-hub/backups`.

**Why a native LXC**

Decision: run it natively in an LXC under systemd. That is the one option where the hub can update itself without compose commands, a Docker socket, or an updater container; Docker is the alternative that was weighed and not chosen.

| Concern | Native in an LXC | Docker container |
| --- | --- | --- |
| Auto-update | The hub swaps in a new release folder and restarts itself under systemd, with no outside helper | Needs an updater container with Docker socket access, or Watchtower; the hub cannot replace itself |
| Setup | One install script creates the user, folders, and service | Compose file; Docker inside an LXC needs nesting, and Proxmox recommends a VM for Docker |
| Resources | Lowest: Node and the app | Adds the Docker daemon |
| Reproducible runtime | Depends on the Node version installed in the LXC | Identical everywhere |
| Backup and rollback | Proxmox snapshot or PBS backup of the whole LXC, plus the hub's own backup | Image tags plus a volume backup |
| Security surface | No Docker socket; unprivileged user with systemd hardening | The updater needs the Docker socket, which is root-equivalent |
| Portability | Linux with a compatible Node | Anywhere Docker runs |

**How native self-update works**

1. The release workflow builds a tarball (compiled server, built UI, production dependencies with native modules prebuilt) and a SHA-256 checksum, and attaches both to the GitHub release.
2. The hub finds the new release, downloads both files, and verifies the checksum.
3. It extracts the release to its own folder, backs up SQLite, and writes an update-pending marker.
4. It switches the `current` symlink to the new folder and exits; systemd restarts it on the new code, and migrations run on start.
5. When the new version passes its self-checks for 60 seconds, it removes the marker.
6. If it crashes first, the launcher script that starts the service sees the marker after two failed starts, points `current` back at the previous release, restores the backup, and starts the old version.

```text
/opt/notify-hub/
  current -> releases/v1.2.0
  releases/            last 3 releases kept
  launcher.sh
/var/lib/notify-hub/
  hub.db
  backups/
  adapters/
/etc/notify-hub.env    APP_SECRET, PORT, HTTPS_PORT
```

- **Node:** install a pinned major version from NodeSource; each release declares the Node version it needs, and the updater refuses a release your Node cannot run.
- **Install:** `install.sh` creates the `notifyhub` user, folders, systemd unit, and Node, then fetches the latest release; run it once in a fresh Debian or Ubuntu LXC.
- **Service:** runs as an unprivileged user with `Restart=always` and `ProtectSystem=strict`, with write access only to the two folders above.
- **Patching:** `unattended-upgrades` for the OS and a nightly Proxmox backup of the LXC.
- **Docker mode:** not part of version 1; if you move to Docker later, the hub would only notify about updates unless an updater container is added.

**Decision made:** native LXC under systemd. The matching changes are in sections 3 and 18.

## 13. Project structure and conventions

A three-package npm workspace (`server`, `web`, and `shared`) keeps server and UI separate while sharing types, and a `CLAUDE.md` at the root keeps every coding session consistent.

```text
notify-hub/
  CLAUDE.md
  PLAN.md
  README.md
  TODO.md
  what-was-done/     work log, one file per day
  scripts/           create-lxc.sh, install.sh, launcher.sh, test-launcher.sh, notify-check.sh,
                     test-notify-check.sh, export-log.sh
  adapters/          _template.js, copied to the data folder on first run; examples/
  examples/          Caddyfile for running Caddy in front of the hub
  .github/workflows/ ci.yml, release.yml
  package.json
  server/
    src/
      index.ts
      config/
      db/            schema, migrations, queries
      ingest/        routes for /hook, body parsing, auth
      adapters/      built-in adapter files, same format as yours
      core/          standard message types, renderer, router
      queue/         worker, retry, rate pacing
      discord/       bot client, channel sync, sender
      api/           admin routes for the UI
      security/      crypto, sessions, redaction
      backups/       backups, restore, compaction
      updates/       release checks, updates, rollback
    test/
      fixtures/      captured payloads per source
  web/
    src/
      pages/
      components/
      lib/
  shared/            Zod schemas and types used by both
```

**Conventions for `CLAUDE.md`**

- TypeScript strict mode; no `any` without a reason.
- Code comments are concise and only describe what the code does; they never mention past changes or history.
- Every adapter has a fixture file and a test before it is considered done. Build adapters from real captured payloads, and do not invent fields that are not in them.
- All config lives in the database; the only environment variables are the ones listed in the deployment section.
- Never log secrets; run all stored payloads through the redaction function.
- Database changes only through numbered migrations.
- Small commits per task, one phase per branch.
- UI components that render full-page layouts use the entire viewport width with a modest buffer around the content.

* The README is the single documentation file: each topic has a short overview and collapsed sections for the details.

## 14. Build phases

The build runs in ten phases, each ending in something you can run and check. Finished phases are one line here; the details are in `what-was-done/`.

- [x] **Phase 0: Foundation.** Repository, workspace, CI, release workflow, and the LXC install scripts.
- [x] **Phase 1: Core pipeline.** Database, ingest, embed renderer, Discord bot, and queue.
- [x] **Phase 2: Web UI shell and live log.** Login, first-run setup, log page, and live events.
- [x] **Phase 3: Sources and routing in the UI.** Sources, routing rules, fallback channel, Discarded page, and mutes.
- [x] **Phase 4: First adapters.** Adapter file format and loader, with Sonarr, Radarr, and Prowlarr.

**Phase 5: More adapters**

- [x] Uptime Kuma adapter, with a fixture captured from your install
- [x] Plex (multipart) with play, stop, and new-library events
- [x] Jellyfin through the Webhook plugin's Generic destination, built from the plugin's source code
- [x] Proxmox with a recommended body template
- [x] TrueNAS alerts
- [x] SABnzbd through Apprise
- [x] Seerr requests and issues
- [x] Health-check adapter with state tracking, the JSON contract, the README section, and the `notify-check.sh` example script
- [x] Kometa runs, errors, and collection changes, built from Kometa's source code
- [ ] Captured fixtures for Kometa and Jellyfin, and a check of the hand-written Seerr fixtures against real messages. `scripts/export-log.sh` writes the received payloads to a file; remove personal details before saving one as a fixture
- [ ] Real upgrade payload from Sonarr or Radarr; the test changes an import fixture until one is captured

Done when: every service on your list sends through the hub (met; only the fixtures are open).

- [x] **Phase 6: Formatting and adapter tools.** Style editor with live preview, layouts per event, the adapter guide, and config forms. Adding adapters from the UI is item 18 in `TODO.md`.

**Phase 7: Hardening**

- [x] Retry and backoff tuning, rate-limit pacing, and a 200-message burst test
- [x] Retention job
- [x] Settings export and import as YAML, with a preview and a backup first
- [x] Self-checks with alerts and recovery messages (section 11)
- [x] An Uptime Kuma monitor on `/health`, set up by hand in Uptime Kuma
- [x] A cap on messages per source, against loops
- [x] Configurable payload redaction list
- [x] Check the pages at phone width and fix what does not fit
- [ ] README screenshots without personal details, and a final read-through so the setup steps are still accurate

Done when: a 200-message burst delivers completely and a bot restart loses nothing.

**Phase 8: Automatic updates**

Details are in sections 18.1 and 18.2. Backups come first, because updates depend on them.

- [x] Maintenance lock and launcher version check (`NOTIFY_HUB_LAUNCHER`), with the launcher refresh on start
- [x] Backup service: `VACUUM INTO` in a worker, no WAL, sessions securely deleted, integrity check, sidecar metadata, and pruning by kind
- [x] Compact the live database: Compact now, and optionally after scheduled backups above a free-space threshold
- [x] Backups page: settings with a cron schedule, Back up now, list, download, delete, and restore with Accept and Cancel
- [x] `launcher.sh` restore from `restore-pending.json`, tested in CI
- [x] Release workflow attaches a manifest (version, Node major and ABI, launcher version, schema number, checksum)
- [x] Updates settings group, migration for update history, and the `/api/updates` routes
- [x] Release checker with stable and pre-release channels, Node check, skip and pin, and the "update available" notice
- [x] Updates page: status, release notes, Check now, Update now with a backup checkbox, Skip, history, and live progress; Accept and Cancel warnings, and the backup block with a typed-version override
- [x] Apply pipeline: download, checksum, extract, optional database backup, marker, symlink switch, restart
- [x] Post-update self-checks, marker removal, launcher refresh, and release and backup pruning
- [x] `launcher.sh` rollback after two failed starts, with database restore when a backup exists, tested in CI with a fake broken release
- [x] Auto-update scheduler: cron expression with presets, timezone, next-run preview, backup-before-auto switch, allow-major, and pause-when-busy
- [x] Roll back to the previous version from the UI
- [x] On the LXC: a scheduled backup appears on the Backups page
- [ ] On the LXC: restore one of those backups
- [x] On the LXC: Update now with a backup installs a new release
- [ ] On the LXC: a scheduled run applies a new pre-release on its cron time
- [ ] On the LXC: a deliberately broken pre-release rolls back and restores the database

Done when: a scheduled backup appears on the Backups page and restores, Update now with a backup updates a test LXC, a scheduled run applies a new pre-release on its cron time, and a deliberately broken release rolls back and restores the database.

- [x] **Phase 9: Switch over.** Every service now sends through the hub. Later features are in `TODO.md`.

## 15. Testing

**Testing plan**

| Level | What is tested |
| --- | --- |
| Unit | Each adapter against its fixtures; renderer truncation; redaction; routing rule matching |
| Integration | Ingest to queue to a mocked Discord sender; retry and backoff; restart recovery |
| End to end | Real test channel; send every event type from each service's Test button |
| Load | Burst of 200 messages from one source; confirm order, pacing, and no loss |
| Failure | Wrong token (discarded and logged), oversize body, malformed JSON, bot offline, Discord 429 and 5xx responses |
| Security | Unauthenticated access to every admin route is rejected; requests with a wrong token never reach the queue; secrets absent from logs and exports |

## 16. Open questions and risks

Most risks come from adapters and Discord limits rather than architecture.

**Decided:** all senders are on the LAN and ingest is never exposed outside; mentions are an option on each routing rule; the hub serves one Discord server.

**Risks**

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Payloads differ between app versions | An adapter silently misses fields | Fixtures from your real versions; unknown fields fall back to a raw field list |
| Discord rate limits | Delayed or dropped messages in bursts | Queue with per-channel pacing; grouping bursts comes later |
| Bot token leaks | Full control of the bot | Encrypted at rest, masked in UI, regenerate from the Discord developer portal if exposed |
| Single point of failure | All alerts stop if the hub is down | Health check, systemd restart, and an Uptime Kuma monitor on /health from a separate service |
| Scope growth | Project never reaches usable | Phases end in working states; extra features such as commands come from `TODO.md`, one at a time |
| Alert loops | Hub alert triggers another alert | A limit of webhooks per source |
| Wrong or guessed tokens | Forged messages or a flooded log | 256-bit random tokens, constant-time check, identical 404 responses, the discarded log, and temporary address blocking |
| Lost APP\_SECRET | Encrypted secrets cannot be read after a restore | The env file is inside the LXC backup; keep a copy in your password manager |

## 18. Automatic updates from GitHub

The hub checks your GitHub repository for new releases, shows them in the UI, and can apply them on its own, with a backup first and automatic rollback if the new version does not start. Folder layout and the launcher are in section 12.

**How it works**

1. You publish a release with a version tag such as `v1.2.0` on GitHub's release page; a GitHub Actions workflow builds the release tarball, a SHA-256 checksum, and the manifest and attaches them to that release. A stable release then deletes the pre-releases up to its version and all but the newest three stable releases; frequent builds go out as pre-releases.
2. The hub calls the GitHub Releases API on a schedule (default every 6 hours) and compares the latest tag with its running version.
3. The Updates page shows the new version and its release notes, with Apply now, Skip this version, or automatic apply.
4. To apply, the hub downloads the tarball, verifies the checksum, extracts it to a new release folder, backs up SQLite, and writes an update-pending marker.
5. It switches the `current` symlink and exits; systemd restarts it on the new code, and migrations run.
6. After 60 seconds of passing self-checks the new version removes the marker. If it fails to start twice, the launcher switches back to the previous release, restores the backup, and the result appears in the UI and in Discord.

**Settings on the Updates page**

| Setting | Choices |
| --- | --- |
| Channel | Stable releases only, or include pre-releases |
| Mode | Notify only, or apply automatically |
| Auto-update schedule | A cron expression, such as `0 4 * * *`, for when automatic updates may run |
| Backup first | Back up the database before Update now (checkbox) and before scheduled updates (switch) |
| Pause when busy | Wait until the queue is empty |
| Pin version | Stay on a chosen version and ignore newer ones |
| Notifications | Post update results to a Discord channel |

**Rules**

- Releases that contain a database migration are marked "includes database changes", and the UI warns when one is applied without a backup.
- Your data folder (`/var/lib/notify-hub`), including adapter files, is never touched; built-in adapters ship inside the release.
- Updates download only from your own repository's releases and must match the checksum.
- A release that needs a newer Node.js than the one installed is shown but not applied, and the notice says which version to install.
- The last 3 releases and last 3 database backups are kept for rollback.

**Options considered**

| Option | Verdict |
| --- | --- |
| Hub updates itself under systemd in an LXC | Chosen: no outside helper, rollback by switching a symlink |
| Docker image with an updater container | Not used: needs the Docker socket, which is root-equivalent |
| Watchtower | Not used: no release notes, backup, or in-app status |
| Git pull and build on the LXC | Avoid: needs build tools and can leave a half-built app |

**Decided:** the repository is public; automatic updates are off by default and run on a cron schedule.

### 18.1 How updates work

Update now and the scheduled auto-update share one pipeline in `server/src/updates/index.ts`, with `eligibility.ts`, `github.ts`, `release.ts`, and `markers.ts` beside it. The full plan it was built from is in the git history of this file.

**Release manifest:** each release carries `notify-hub-vX.Y.Z.manifest.json` with `version`, `node`, `abi`, `launcher`, `schema`, and `sha256`, so the hub decides before downloading.

- `schema` is the number of migrations. A higher one than the hub's is marked "includes database changes".
- `abi` must equal the running `process.versions.modules`, because native modules are compiled for it.

**Checker:** runs every 6 hours and on Check now; the repository is a constant in code. It picks the newest release that fits the channel, pin, skip list, and ABI, and shows a newer one that does not fit with the reason. It reads manifests for the five newest releases of each channel. State lives in the `updates.state` setting, and a version is announced to Discord once.

**Scheduler:** a `croner` job with the schedule and timezone from `updates.settings`. It skips a new major unless allowed, a version that was rolled back, and a release with database changes when its backup switch is off. It waits up to 10 minutes for an empty queue. Missed runs are not caught up.

**Maintenance lock:** one lock in `server/src/core/maintenance.ts` covers backups, compaction, apply, roll back, restore, and pruning. Marker files exclude each other: apply and roll back are refused while `restore-pending.json` exists, restore while `update-pending.json` does.

**Apply:**

1. Preflight: the release layout, launcher version 2 or later, no marker, and enough disk space (three times the database when a backup is taken). A release with database changes and no backup is refused unless `override` equals the target version; the server checks this.
2. Download into `releases/<tag>.partial`, only from GitHub hosts, with a size cap and a timeout; check the SHA-256 against the `.sha256` file and the manifest; extract, check the version, and rename.
3. Take a `pre-update` backup if chosen, write `update-pending.json`, switch the `current` symlink, and exit 0 so systemd starts the new code. Undelivered messages stay in the queue.

**Confirming:** the new version runs self-checks for 60 seconds. Discord being offline does not fail them. Passing removes the marker, records the success, and prunes; failing exits 1 so the launcher counts the attempt. A process frozen for 30 seconds is killed while the marker is present. A marker the launcher should have handled is recorded as a failure on start and removed.

**Launcher (`scripts/launcher.sh`, version 3):**

- It counts starts in the marker, or in empty `.update-start.N` files when the disk is full. After two failed starts it points `current` back, sets the database aside with its `-wal` and `-shm` files, copies the backup into place, and writes `update-result.json`.
- Without a backup only the code goes back, and the old version may refuse the newer schema. This is why such a release needs the override.
- Roll back from the UI takes a `pre-restore` backup, then writes the same marker in reverse with `attempts: 2`, so it uses the same code path. Without a previous release folder it reports `rollback-failed` and keeps running.
- If both markers exist, it leaves the database alone and cancels the restore.
- It reads and writes JSON with `node -e`, since Node is always installed.
- When no marker is present, the hub replaces an older installed launcher with its release's copy and restarts once. A release that is not confirmed never does this.

**History:** the `updates` table logs updates, rollbacks, restores, compactions, and skipped scheduled runs. Outcomes across a database swap are added on start, because the restored database is older than the row written before the restart.

| Route | Purpose |
| --- | --- |
| `GET /api/updates` | Status, latest release, eligibility, history, next runs |
| `POST /api/updates/check` | Check now |
| `POST /api/updates/apply` | `{ version, backup: boolean, override?: string }` |
| `POST /api/updates/skip` | `{ version }` |
| `POST /api/updates/rollback` | Roll back to the previous release |
| `GET/PUT /api/updates/settings` | The `updates.settings` group |

### 18.2 How backups work

One function in `server/src/backups/` makes every backup, under the maintenance lock.

- It runs `VACUUM INTO` a `.partial-*` file in a worker thread. This only reads in WAL mode, so ingest and the queue go on, and freed pages are not copied.
- On the copy it turns WAL off, deletes the `sessions` rows with `secure_delete`, and runs an integrity check. Only then is it renamed to `hub-<kind>-<version>-<timestamp>.db`, mode 0600, with a `.json` file beside it for the page.
- Kinds: `scheduled` (keeps 7), `manual` (kept until deleted), `pre-update` (keeps 3, never pruning the one a pending update needs), and `pre-restore` (kept until deleted). The counts of the first three are settings.
- Secrets inside stay encrypted, so another machine needs the same `APP_SECRET`.
- A name must match a fixed pattern before any file is touched. A backup always goes to `DATA_DIR/backups`.

**Restore:** needs launcher version 2 or later, and refuses a backup with a newer schema; an older one is migrated on start. The hub takes a `pre-restore` backup, writes `restore-pending.json`, and exits. The launcher swaps the database file while the hub is stopped.

**Compaction:** the database uses `auto_vacuum = INCREMENTAL`. Compaction frees pages in small steps on the hub's own connection, since a `VACUUM` in a worker would freeze the event loop. A file made without this is rewritten once on start. It runs on Compact now, which backs up first, or after a scheduled backup when at least 25% and 10 MB can be freed.

| Route | Purpose |
| --- | --- |
| `GET /api/backups` | List, settings, next runs, disk space |
| `POST /api/backups` | Back up now `{ note? }` |
| `GET /api/backups/:name/download` | The file, with `Cache-Control: no-store` |
| `POST /api/backups/:name/restore` | Restore and restart |
| `DELETE /api/backups/:name` | Delete |
| `GET/PUT /api/backups/settings` | The `backups.settings` group |

## 19. Extra features

Future features are in `TODO.md`, each with a scope, a done-when condition, and a prompt for Claude. It also has the order of work: what to do next, and what can wait.
