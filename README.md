![Notify Hub: self-hosted webhook router for Discord](.github/assets/banner.png)

# Notify Hub

Self-hosted webhook router for Discord. Point all your services at one endpoint; the hub gives each one its own token, standardizes every message, and posts it to the right channel through a bot, all managed from a live web UI.

![Live log](docs/live-log.png)

**Contents:** [Quick start](#quick-start) · [Install](#install) · [Sources and tokens](#sources-and-tokens) · [Adapters](#adapters) · [Routing and formatting](#routing-and-formatting) · [Web UI](#web-ui) · [Reliability and self-checks](#reliability-and-self-checks) · [Remote access](#remote-access) · [Updates](#updates) · [Security](#security) · [API reference](#api-reference) · [Moving from Notifiarr](#moving-from-notifiarr) · [Development](#development) · [Roadmap](#roadmap)

## Quick start

1. On the Proxmox host, run the install command (below).
2. Open `http://<lxc-ip>:8080`, enter the setup code the installer printed, create the admin login, paste your Discord bot token, and pick your server.
3. Add a source, choose its adapter, and paste the generated URL into the service.

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Pdiddy973/notify-hub/main/scripts/create-lxc.sh)"
```

---

## Install

The hub runs natively in a small Debian LXC as a systemd service. One command on the Proxmox host creates the container and installs everything; the same installer also works inside an LXC you already have.

<details>
<summary>What it does</summary>

`scripts/create-lxc.sh` runs on the Proxmox host:

- Picks the next free container ID (or uses `CTID`) and downloads the Debian 12 template with `pveam` if it is missing.
- Creates an unprivileged container with 1 core, 512 MB RAM, a 4 GB disk, DHCP networking, and start on boot.
- Starts it, runs `install.sh` inside, and prints the web address.

`scripts/install.sh` runs inside the LXC as root:

1. Checks for Debian or Ubuntu.
2. Installs `curl`, `jq`, `ca-certificates`, `unattended-upgrades`, and the pinned Node.js major version from NodeSource.
3. Creates the `notifyhub` user and the folders below.
4. Downloads the latest GitHub release and checksum, verifies it, and extracts it.
5. Writes `/etc/notify-hub.env` with a generated `APP_SECRET`.
6. Installs `launcher.sh` and the systemd unit, then starts the service.

</details>

<details>
<summary>Install commands</summary>

On the Proxmox host (creates the LXC and installs the hub):

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Pdiddy973/notify-hub/main/scripts/create-lxc.sh)"
```

Override the defaults with variables (`CTID`, `HOSTNAME`, `STORAGE`, `BRIDGE`, `CORES`, `MEMORY`, `DISK`):

```bash
CTID=120 STORAGE=local-lvm BRIDGE=vmbr0 bash -c "$(curl -fsSL https://raw.githubusercontent.com/Pdiddy973/notify-hub/main/scripts/create-lxc.sh)"
```

Inside an existing Debian or Ubuntu LXC, as root:

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Pdiddy973/notify-hub/main/scripts/install.sh)"
```

The same thing by hand (adjust the template name to what `pveam list local` shows):

```bash
pct create 120 local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst \
  --hostname notify-hub --cores 1 --memory 512 --swap 256 \
  --rootfs local-lvm:4 --net0 name=eth0,bridge=vmbr0,ip=dhcp \
  --unprivileged 1 --onboot 1 --start 1
pct exec 120 -- bash -c "$(curl -fsSL https://raw.githubusercontent.com/Pdiddy973/notify-hub/main/scripts/install.sh)"
```

Private repository: create a fine-grained token limited to this repository with read-only Contents access, export it as `GITHUB_TOKEN`, and pass it in the curl header. The scripts use the same token to download the release.

```bash
export GITHUB_TOKEN=<token>
bash -c "$(curl -fsSL -H "Authorization: Bearer $GITHUB_TOKEN" -H "Accept: application/vnd.github.raw+json" \
  https://api.github.com/repos/Pdiddy973/notify-hub/contents/scripts/create-lxc.sh)"
```

Inside an existing LXC, use the same command with `install.sh` in place of `create-lxc.sh`.

Both scripts also accept `VERSION` (a release tag such as `v0.1.0`; the latest release by default) and `REPO` (`owner/name`).

</details>

<details>
<summary>Folders and service</summary>

```text
/opt/notify-hub/
  current -> releases/v1.2.0
  releases/            last 3 releases kept
  launcher.sh
/var/lib/notify-hub/
  hub.db
  backups/
  adapters/
/etc/notify-hub.env    APP_SECRET, PORT, UI_PORT
```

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
ProtectHome=true
ReadWritePaths=/opt/notify-hub /var/lib/notify-hub
UMask=0027

[Install]
WantedBy=multi-user.target
```

Logs: `journalctl -u notify-hub -f`. Status: `systemctl status notify-hub`.

</details>

<details>
<summary>Configuration</summary>

Set in `/etc/notify-hub.env`; everything else is configured in the web UI.

| Variable | Purpose |
| --- | --- |
| `APP_SECRET` | Encryption key for stored secrets, generated by the installer (required) |
| `PORT` | LAN listener, default 8080 |
| `UI_PORT` | Localhost-only listener used by the tunnel, default 8081 |
| `DATA_DIR` | Data folder, default `/var/lib/notify-hub` |
| `LOG_LEVEL` | Log verbosity |

Keep a copy of `APP_SECRET` in your password manager; without it, stored secrets cannot be read after a restore.

</details>

<details>
<summary>Repair and uninstall</summary>

Running `install.sh` again repairs the install and never touches the data folder or the env file.

To uninstall:

```bash
systemctl disable --now notify-hub
rm -rf /opt/notify-hub /etc/notify-hub.env /etc/systemd/system/notify-hub.service
userdel notifyhub
```

The data folder `/var/lib/notify-hub` is kept unless you delete it.

</details>

---

## Sources and tokens

A source is one connected service. Each source has its own adapter, its own settings, and its own automatically generated token, so one leaked or mistyped token only affects that source.

<details>
<summary>What it does</summary>

- Gives every service a webhook URL of the form `/hook/<source-id>/<token>`.
- Checks the token before anything else; a request with a wrong token never reaches an adapter, the queue, or the message log.
- Records rejected requests in a separate Discarded log.

</details>

<details>
<summary>Add a source</summary>

1. Open Sources and choose Add source.
2. Pick a type (adapter) and a name. The id is suggested from the name; it is part of the webhook URL and cannot change later. The ids `hub` and `test` are reserved for the hub's own alerts and the test source from first-run setup. The hub generates a 256-bit random token.
3. Choose Copy URL (or the ready-made script for health checks) and paste it into the service, following the setup help shown on the page. URLs start with the **Webhook address** from Settings, such as `http://192.168.1.20:8080`. Without one they use the address in your browser, which is wrong when you browse the hub as `localhost`.
4. Use Send a test message to confirm a message arrives, then add a [routing rule](#routing-and-formatting) if none covers the source yet.

You never type or invent a token. The New adapter flow ends with the same step, so a new adapter file gets a source and URL straight away.

- Turning a source off discards its webhooks (logged as `disabled source`) until it is turned on again.
- Deleting a source also deletes the rules made only for it; its messages stay in the log.
- Lists never contain the token. Copy URL and Show fetch the URL only when you click them.

</details>

<details>
<summary>Tokens and the discarded log</summary>

- The token goes in the URL path, or in an `X-Hub-Token` header for services that can set headers but not long URLs.
- A wrong or missing token gets a generic 404, identical to an unknown source, so nothing can be probed.
- The Discarded page lists one row per sender and reason (wrong token, missing token, expired token, unknown source, disabled source), with a repeat count, client address, user agent, and the source that was tried, linked when that source exists. It never stores the body, or the token sent beyond its first 4 characters and length.
- An address that sends more than 20 bad requests in 10 minutes is blocked for 15 minutes and answered with 429, without further logging. The block covers every webhook from that address, including valid ones, so list hosts that run several services under Never block. Blocked addresses are shown on the page with an Unblock button, and blocks last through a restart.
- A spike alert posts to the alert channel (set in Settings) when discards reach 50 in 10 minutes, at most once per 10 minutes. 0 turns it off.
- The log keeps 7 days and at most 10,000 rows, dropping the oldest first. The dashboard and the nav bar show how many requests were discarded today.
- Every number above is a setting on the Discarded page.

</details>

<details>
<summary>Rotate a token</summary>

Rotate token creates a new token and keeps the old one valid for 10 minutes, so you can update the sender without losing messages. The source page shows until when the old token works.

- After the 10 minutes, the old token is rejected and logged as `expired token`, which points at a sender that still needs updating.
- Rotating again within the 10 minutes ends the oldest token at once.
- Tokens are stored encrypted, so the URL can be shown again from the source page.

</details>

---

## Adapters

An adapter turns one service's raw request into standard messages. Each adapter is a single file, and the built-in ones use the same format as yours.

<details>
<summary>What it does</summary>

- Takes a request body (JSON, form, or text) and returns zero or more standard messages.
- Declares the fields the UI asks for when you add a source of that type.
- Ships sample payloads that are checked on every load, run by the Run samples button, and sent by the source's test button.
- Your files live in `adapters/` inside the data folder (`/var/lib/notify-hub/adapters`). The hub loads them on start and reloads a file within a second of saving it; if a change breaks it, the last working version keeps running.
- The Adapters page lists every adapter with its status (Loaded, Samples failing, or Error), the error with its file and line, and the network permissions it asks for.

</details>

<details>
<summary>Included adapters</summary>

| Service | How it sends | Notes |
| --- | --- | --- |
| Sonarr | Settings, Connect, Webhook | Built in. Grab, import, upgrade, import-complete, rename, health, health-restored, and test; other events keep their own name |
| Radarr | Settings, Connect, Webhook | Built in. Grab, import, upgrade, movie-added, rename, health, health-restored, and test |
| Prowlarr | Settings, Notifications, Webhook | Built in. Grab, health, health-restored, and test |
| Plex | Webhooks (needs Plex Pass) | Multipart form with a JSON `payload` field; play, stop, new library item |
| SABnzbd | Notification script or Apprise | A short script posts JSON to the hub |
| Proxmox | Notification target of type webhook | Paste the recommended body template |
| Dockhand | Depends on what it supports | Falls back to an adapter file or the health-check script |
| Uptime Kuma | Notification of type Webhook | Up, down, pending, and maintenance statuses |
| Health-check script | `curl` from any machine | Fixed JSON contract, see below |

</details>

<details>
<summary>Write your own adapter</summary>

The hub copies a commented `_template.js` into the adapters folder on first start. Copy it to a new name such as `my-service.js`, then change `id`, `name`, `normalize`, and `samples`. A New adapter button and `npm run new-adapter <name>` are planned.

- `adapters/examples/log-only.js` in the repository stores whatever a service sends as a debug message, with the raw payload in the log. Copy it into the adapters folder and give a new service the type Log only to see its payloads before writing an adapter.
- Files starting with an underscore are never loaded as adapters, but adapters can import them as shared helpers.
- An adapter can import only files inside the adapters folder: no npm packages and no `node:` modules.
- Files can be JavaScript (`.js`, `.mjs`) or TypeScript (`.ts`).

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
  // turn one request into standard messages; may be async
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

For simple services, a declarative `map` can replace `normalize`. `{{body.x}}`, `{{headers.x}}`, and `{{config.x}}` are filled from the request. An optional part or field whose placeholders are all empty is left out, so `'{{body.ping}} ms'` never shows a bare ` ms`:

```js
map: {
  event: '{{body.event}}',
  severity: { from: 'body.status', values: { up: 'success', down: 'error' }, default: 'info' },
  title: '{{body.event}} on {{body.host}}',
  fields: [{ name: 'Ping', value: '{{body.ping}} ms', inline: true }],
}
```

</details>

<details>
<summary>Adapter fields</summary>

| Field | Required | Meaning |
| --- | --- | --- |
| `id`, `name` | Yes | Identifier and display name; a file with the same `id` as a built-in overrides it |
| `parse` | Yes | `json`, `form`, or `text` |
| `normalize` or `map` | Yes | `normalize({ body, headers, config, fetch })` returns an array of standard messages (or a promise of one); an empty array ignores the event on purpose |
| `samples` | Yes | At least one `{ name, body, headers? }`; checked on load, the first one is sent by the test button |
| `version` | No | Your version number, shown on the Adapters page |
| `config` | No | Fields per source, each `{ type: 'string' \| 'number' \| 'boolean', label, default?, help? }`; `normalize` receives the defaults overridden by the source's values |
| `style` | No | Default `icon` (http or https URL) and `colors` per severity (`#rrggbb`); applied with the planned style editor |
| `help` | No | Setup text on the source page |
| `permissions` | No | `['fetch:api.example.com']`, one entry per host the adapter may call; each is approved on the Adapters page |

Unknown fields are refused, so a typo such as `normalise` shows as an error instead of being ignored. Adapters never handle tokens: the hub checks them first.

</details>

<details>
<summary>Testing and safety</summary>

- Every load runs all `samples` and checks that each result is a standard message. Run samples on the Adapters page shows the embeds they produce. A button that saves the last received payload as a new sample is planned.
- Syntax errors, bad shapes, and thrown errors show on the Adapters page with the file, line, and column, such as `boom (my-service.js:12:11)`. The same text is stored with a message whose adapter failed.
- Adapters run in one worker thread, one request at a time, and receive only the request data, never the database or secrets.
- **Limits:** 5 seconds per call and 64 MB of memory. An adapter that runs over is stopped, its message gets the plain fallback embed, and the worker restarts with every adapter loaded again.
- **What an adapter can reach:** each adapter runs in its own JavaScript context that holds only the language built-ins (such as `JSON`, `Math`, `Date`, `Intl`, and `Promise`). There is no `process`, `require`, `import()`, timer, `URL` class, or file and network access, and `console` output is discarded. Only text passes between the adapter and the hub, so changing a built-in affects that one adapter only. The worker itself starts with an empty environment, so `APP_SECRET` is not in it either.
- **Network:** `fetch` is missing until you approve a `fetch:<host>` permission on the Adapters page. The `fetch(url, { method, headers, body })` an adapter receives reaches only its approved hosts, over http or https. It refuses redirects, reads at most 1 MB, and returns `ok`, `status`, `headers.get()`, `text()`, and `json()`.
- This is not a hard sandbox, so only put files you wrote or trust in the adapters folder.
- Rule for every adapter: capture a real payload first, save it as a fixture, and write the test before the mapping.

</details>

<details>
<summary>Writing adapters with Claude</summary>

Paste a real payload and ask for an adapter that follows `adapters/_template.js` and the fields table above. Save the payload under `samples` first so the result is tested straight away.

</details>

<details>
<summary>Uptime Kuma setup</summary>

In Uptime Kuma, open Settings, Notifications, add a notification of type Webhook, paste the source URL from the hub, choose the JSON content type, and turn on Apply on all existing monitors. Heartbeat status maps to severity: up is success, down is error, pending is warning, maintenance is info. A recovery also shows how long the monitor was down.

</details>

<details>
<summary>Health-check script and contract</summary>

For any machine or service without a built-in adapter, `scripts/notify-check.sh` runs checks and posts the results in one fixed format. The Sources page shows the script with that source's URL and token already filled in.

| Field | Required | Meaning |
| --- | --- | --- |
| `host` | Yes | Machine name, used as the title prefix |
| `check` | Yes | Check name, such as `disk /` or `plex` |
| `status` | Yes | `ok`, `warn`, or `fail` |
| `message` | No | One line of detail |
| `value` | No | A number such as a percentage or milliseconds |
| `unit` | No | Unit for the value |
| `details` | No | Object of extra name and value pairs, shown as embed fields |

Status maps to severity (ok is success, warn is warning, fail is error). With Only post when status changes on, which is the default, the hub posts the first result and then only changes, such as a recovery with the time spent in the previous state.

- Needs `bash`, `curl`, and `jq`.
- To add a check, write a function that calls `report`, then list it at the bottom of the script.
- Run it every 5 minutes from cron: `*/5 * * * * /opt/notify-check.sh`
- To send a single message from any script:

```bash
curl -fsS -X POST "$HUB_URL" -H 'Content-Type: application/json' \
  -d '{"host":"nas","check":"backup","status":"ok","message":"Backup finished"}'
```

</details>

<details>
<summary>Discord-format passthrough</summary>

`POST /hook/<source-id>/<token>/discord` accepts payloads written for Discord webhooks, so services that can only send those still work; the hub reads the embed and restyles it.

</details>

---

## Routing and formatting

Routes decide which Discord channel gets a message, and one renderer gives every message the same look.

<details>
<summary>Routing rules</summary>

- Rules form one list, checked from the top. Drag a rule, or use its arrows, to change the order.
- A rule applies to one source or to any source, and can have conditions:
  - **Events:** a list of event names, matched without case.
  - **Severities:** a list; any one matches.
  - **Text contains:** searched in the title, body, and fields, without case.

  Every condition that is set must match, and a rule with no conditions matches every message.
- The first matching rule sends the message to its channel and stops the search. Turn on Also check later rules to let later rules add more channels, for example "every error also goes to #alerts". A message goes to each channel only once.
- A rule can **drop** messages instead, for example debug messages from one source. A matching drop rule stops the search and posts nothing, not even to the fallback channel. Rules above it that continue still send, and the log shows the message as dropped.
- **Mentions:** a rule can ping roles or users along with the embed. Use Discord's syntax, separated by spaces:
  - `@here` or `@everyone`
  - `<@&role id>` for a role, `<@user id>` for a user

  To copy an id, turn on Developer Mode in Discord, then right-click the role or user. Only the mentions on the rule notify; text inside a message never pings anyone. For `@here`, `@everyone`, and roles that are not mentionable, the bot needs the Mention Everyone permission. When two rules send to the same channel, their mentions are combined.
- Channels come from the bot, so targets are dropdowns, not pasted IDs.
- Messages that no rule matches go to the fallback channel, set on the Routing or Settings page, or are logged as unrouted if none is set. The log marks fallback deliveries.
- The rule tester runs a typed message, or one loaded from the log, through the rules and active mutes without sending anything, and says why each rule did or did not match. While a rule is being edited, the tester can include the unsaved version.
- A message that failed, or was not sent anywhere, can be sent again from its detail panel:
  - **Resend failed deliveries** queues the failed sends again.
  - **Route again** runs an unrouted, muted, or dropped message through the current rules and mutes.

</details>

<details>
<summary>Mute and snooze</summary>

- A mute silences one source, one rule, or one event name from every source, for 1 hour, 8 hours, 24 hours, a week, a custom number of hours, or until it is removed.
- Muted messages are still received and kept in the log with status `muted`; they are not posted.
- A mute can still let errors through, so a source in maintenance stays quiet unless something breaks.
- A muted rule still counts as a match, so the message does not go to the fallback channel.
- Mute sources and rules from their rows on the Sources and Routing pages. The Muted page lists every active mute, adds event mutes, and has Unmute buttons. Mutes end on their own.
- This is different from turning a source off: a source that is off rejects its webhooks, which appear on the Discarded page.

</details>

<details>
<summary>Message format</summary>

Every adapter outputs one internal shape:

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

Optional `key` identifies what a message is about (for example host plus check) so the hub can track state changes.

</details>

<details>
<summary>Embed layout and severity colors</summary>

| Severity | Meaning | Color |
| --- | --- | --- |
| info | Neutral updates | Blue |
| success | Completed or healthy | Green |
| warning | Needs attention soon | Amber |
| error | Failed or down | Red |
| debug | Verbose or test | Grey |

- Author line: source icon and name. Title and URL from the message; description is the body.
- Up to 25 fields (Discord's limit), inline where marked; thumbnail or image when provided.
- Footer: event type, with the received time as the timestamp.
- Discord limits are enforced (title 256, description 4096, 25 fields, 6000 characters in total); overflow is cut with an ellipsis and the full text stays in the log.
- Per-source color map, icon, visible fields, and title template are set on the Formatting page with a live preview.

</details>

---

## Web UI

The UI is the control plane: setup, daily monitoring, and every setting live here, and the log updates live without a refresh. It works on a phone and defaults to dark mode.

<details>
<summary>Pages</summary>

| Page | What it does |
| --- | --- |
| First-run setup | Create the admin account, paste the bot token, pick the server, sync channels |
| Dashboard | Messages, failures, unrouted messages, and discarded requests today; queue depth, bot status, and messages and last message per source |
| Live log | Streaming table with filters for source, status, severity, and text |
| Message detail | Raw payload with a Copy body button, normalized message, embed preview, delivery attempts and errors, resend |
| Sources | Add a source, copy its URL, setup help, test send, enable, rotate token, delete |
| Routing | Rules, priority, conditions, channel, fallback channel, rule tester |
| Formatting | Per-source colors, icon, title template, visible fields, live preview |
| Adapters | Loaded files, status and errors with line numbers, run samples, approve network permissions; New adapter is planned |
| Updates | Running version, check now, release notes, apply, roll back, settings |
| Muted | Active mutes of sources, rules, and events, with Unmute and a form for new mutes |
| Discarded | Requests rejected for a wrong token or unknown source, with filters, blocked addresses, and settings |
| Settings | Discord connection, alert and fallback channels, webhook address, retention, body size limit, admin password, remote access, export and import |

</details>

<details>
<summary>Behavior</summary>

- Live updates use server-sent events; failures are highlighted.
- Errors always say where and why: adapter failed, no route matched, Discord rejected the message, rate limited, or bot offline.
- The bot token is never shown after saving; source tokens are masked in lists with Copy URL and Rotate actions.

</details>

---

## Reliability and self-checks

No message is silently lost: every valid request is stored first, delivery is retried, and anything that cannot be delivered stays visible in the log. The hub also tests itself every minute and tells you in Discord when something stops working.

<details>
<summary>Queue and retries</summary>

- The raw request is written to SQLite before the 202 response is sent, and the queue survives restarts.
- Retries use exponential backoff (for example 2s, 10s, 1m, 5m, 30m) up to a maximum, then the delivery is marked failed and can be resent from the UI.
- Sends are paced per channel and honor Discord's `retry-after`.
- If the bot is offline, messages wait in the queue and send when it reconnects.
- A broken adapter keeps the raw payload and sends a plain-text fallback embed.

</details>

<details>
<summary>Retention and backups</summary>

- A daily job deletes messages and deliveries older than the retention setting (default 30 days); the Discarded log has its own shorter setting.
- SQLite runs in WAL mode with periodic vacuum and a nightly backup copy in `/var/lib/notify-hub/backups`.
- Also run a nightly Proxmox backup of the whole LXC.

</details>

<details>
<summary>Self-checks</summary>

| Check | How it is tested | Failure means |
| --- | --- | --- |
| Database | Write and read a test row | SQLite locked, disk full, or file damaged |
| Queue worker | Oldest queued item is young enough and the worker ran recently | Worker stuck or crashed |
| Ingest path | A silent canary request through a built-in canary source | Web server, router, or adapter loader broken |
| Discord connection | Gateway connected and a REST call succeeds | Bot offline, token revoked, or a Discord outage |
| Channel access | Bot can view and send in each routed channel | A channel was deleted or permissions changed |
| Adapters | Every adapter file loads and passes its samples | A broken or edited adapter file |
| Tunnel (if enabled) | The `cloudflared` service is active | Remote access is down; local access is unaffected |

- A check must fail twice in a row before alerting.
- Alerts go to a dedicated alert channel as an error embed with what failed, since when, and the last error; a recovery embed follows with the downtime.
- If Discord itself is the problem, the UI shows a red banner and the failure is logged; an optional fallback (a plain Discord webhook to another server, ntfy, or email) can send the alert.
- `GET /health` returns only ok or not ok without a login; the dashboard shows each check.

</details>

<details>
<summary>If the whole hub is down</summary>

Nothing inside the hub can announce that it is down. Add an Uptime Kuma HTTP monitor on `/health`, which alerts through its own path, and optionally a push heartbeat from the hub to a Kuma push monitor.

</details>

<details>
<summary>If the web UI stops loading</summary>

Run these inside the LXC before restarting anything, then read the log for the lines below:

```bash
systemctl status notify-hub --no-pager
curl -sv -m 5 http://127.0.0.1:8080/health
journalctl -u notify-hub --since "15 min ago" --no-pager -o cat
```

| Log line | Meaning |
| --- | --- |
| `The server is frozen: the main thread has not run for N s` | The hub is stuck on one task and answers nothing; written by a watchdog thread, so it appears even while the hub cannot log |
| `The server was blocked and did not answer requests` | The hub was stuck and has recovered; `blockedMs` says for how long |
| `Request is still running` | A request has run for over 10 s; `route` names the page or action |
| `Slow request` | A request took over 2 s |
| `Admin change` | A change made in the UI, with the route only (never the body) |
| `Adapters are still loading` | Adapter loading has taken over 30 s; adding a source and source pages wait for it |
| `Discord connecting`, `Discord connection stopped` | Bot reconnects, with how long the stop took |
| `Shutdown step done`, `Shutdown did not finish in time` | Each step of a stop or restart; a stop that takes over 10 s exits anyway |

No line in the log while the page is failing means the requests never reached the hub, which points to the network or the browser rather than the hub.

</details>

---

## Remote access

Nothing from outside needs to reach your network. To open the web UI away from home, a Cloudflare Tunnel makes an outbound-only connection from the LXC to Cloudflare, and only the UI goes through it, behind Cloudflare Access. Webhooks, the bot, and health checks stay on your LAN.

<details>
<summary>What it does</summary>

The hub runs two listeners:

| Listener | Address | Serves |
| --- | --- | --- |
| LAN | `0.0.0.0:8080` (`PORT`) | Everything: ingest, health, web UI, admin API |
| Tunnel | `127.0.0.1:8081` (`UI_PORT`) | Web UI and admin API only; the `/hook` and `/health` routes do not exist on it |

</details>

<details>
<summary>Set up the tunnel</summary>

1. In Cloudflare Zero Trust, open Networks, then Tunnels, create a tunnel, and copy its token.
2. Add a public hostname such as `hub.yourdomain.com` that points to `http://localhost:8081`.
3. Open Access, then Applications, and add a self-hosted application for that hostname with a policy that allows only your email.
4. On the LXC, run the tunnel script with the token:

```bash
sudo /opt/notify-hub/current/scripts/setup-tunnel.sh <token>
```

5. In the hub under Settings, then Remote access, enter the hostname, your Access team domain, and the application AUD tag, and turn on Require Cloudflare Access.
6. From outside your network, open the hostname: the Access login appears, then the hub login, and `/hook/anything` on that hostname returns 404.

The installer accepts the same token as `TUNNEL_TOKEN=<token>` in front of the install command.

</details>

<details>
<summary>How it stays safe</summary>

- No port forwarding and no public IP; the LXC firewall can also drop everything except LAN traffic to port 8080.
- The tunnel target has no webhook routes at all.
- Every request on the tunnel listener must carry a valid Cloudflare Access token, verified against your team domain and AUD tag.
- The hub login still applies after Access; an option lets you trust the Access identity and skip the second login.
- The live log works through the tunnel: the event stream sends a keep-alive every 15 seconds.
- If the token leaks, rotate it in the Cloudflare dashboard.

</details>

---

## Updates

The hub checks your GitHub repository for new releases, shows them in the UI, and can apply them on its own, with a backup first and automatic rollback if the new version does not start.

<details>
<summary>How it works</summary>

1. You push a version tag such as `v1.2.0`; a GitHub Actions workflow builds a release tarball and a SHA-256 checksum and attaches both to the release.
2. The hub checks the GitHub Releases API on a schedule (default every 6 hours).
3. The Updates page shows the new version and its release notes, with Apply now, Skip this version, or automatic apply.
4. To apply, the hub downloads the tarball, verifies the checksum, extracts it to a new release folder, backs up SQLite, and writes an update-pending marker.
5. It switches the `current` symlink and exits; systemd restarts it on the new code and migrations run.
6. After 60 seconds of passing self-checks the marker is removed. If the new version fails to start twice, `launcher.sh` switches back to the previous release and restores the backup, and the result appears in the UI and in Discord.

Publish a release:

```bash
git tag v0.1.0
git push origin v0.1.0
```

</details>

<details>
<summary>Settings</summary>

| Setting | Choices |
| --- | --- |
| Channel | Stable releases only, or include pre-releases |
| Mode | Notify only, or apply automatically |
| Maintenance window | Only apply between set hours |
| Pause when busy | Wait until the queue is empty |
| Pin version | Stay on a chosen version |
| Notifications | Post update results to a Discord channel |

</details>

<details>
<summary>Safety rules</summary>

- Releases with a database migration apply only inside the maintenance window.
- Your data folder, including adapter files, is never touched; built-in adapters ship inside the release.
- Updates download only from your own repository's releases and must match the checksum.
- A release that needs a newer Node.js than the one installed is shown but not applied.
- A private repository needs a read-only fine-grained GitHub token, stored encrypted in settings.
- The last 3 releases and 3 database backups are kept for rollback.

</details>

---

## Security

The hub holds your bot token and routing, so it is LAN-first, authenticates every admin action, and keeps secrets encrypted.

<details>
<summary>Summary</summary>

| Concern | Approach |
| --- | --- |
| Ingest authentication | Per-source random token, generated by the hub, stored encrypted, and compared in constant time; wrong tokens are discarded and logged; a rotated token works for 10 more minutes only; the API returns a token only from the explicit URL request on the source page |
| First-run setup | Creating the admin account needs a one-time code from the hub log (installer output or `journalctl -u notify-hub`), so nobody else on the network, or a website using DNS rebinding, can claim the hub first |
| Admin login | Local account with an Argon2 password hash; HttpOnly, SameSite=Strict session cookie whose id is stored only as a hash; addresses are blocked for 10 minutes after 5 failed logins; changes sent from other sites are refused; changing the password needs the current one and logs out every other session |
| Remote UI access | Cloudflare Tunnel plus Access in front of a localhost-only listener |
| Public exposure | Nothing inbound; `/hook/*` is not served on the tunnel listener |
| Secrets at rest | AES-256-GCM with a key from `APP_SECRET` |
| Payload redaction | Any header or field whose name contains authorization, cookie, password, passwd, secret, token, apikey, privatekey, or credential is masked before storage |
| Request limits | Body size cap, per-source rate limit, request timeout, address blocking for bad tokens, a discarded log with a row cap and retention |
| Discord permissions | View channel, send messages, and embed links only |
| Service account | Unprivileged `notifyhub` user with systemd hardening and no Docker socket |
| Exports | Exclude secrets by default |

</details>

---

## API reference

<details>
<summary>Ingest (called by your services)</summary>

| Method and path | Purpose |
| --- | --- |
| `POST /hook/:sourceId/:token` | Receive a webhook; returns 202 fast, work happens in the queue |
| `POST /hook/:sourceId/:token/discord` | Accept Discord-format payloads and restyle them |
| `GET /health` | Ok or not ok, no login |

Responses: 202 stored, 404 for a wrong token or unknown source (the same response), 413 oversize body, 429 temporarily blocked address. The body limit is 1 MB by default and is set in Settings; a change applies after a restart.

</details>

<details>
<summary>Admin API (used by the web UI)</summary>

| Resource | Endpoints |
| --- | --- |
| Setup and session | `POST /api/setup`, `POST /api/login`, `POST /api/logout` |
| Discord | `GET/PUT /api/discord`, `POST /api/discord/sync-channels` |
| Sources | `GET/POST /api/sources`, `GET/PATCH/DELETE /api/sources/:id`, `POST /api/sources/:id/rotate-token`, `POST /api/sources/:id/url` (the only response with the token), `POST /api/sources/:id/test` |
| Routes | `GET/POST /api/routes`, `PATCH/DELETE /api/routes/:id`, `PUT /api/routes/order`, `POST /api/routes/preview` |
| Messages | `GET /api/messages`, `GET /api/messages/:id`, `POST /api/messages/:id/resend` |
| Mutes | `GET/POST /api/mutes`, `DELETE /api/mutes/:id` |
| Live feed | `GET /api/stream` (server-sent events) |
| Adapters | `GET /api/adapters`, `POST /api/adapters/:id/run-samples`, `PUT /api/adapters/:id/permissions`; `POST /api/adapters` (New adapter) is planned |
| Updates | `GET /api/updates`, `POST /api/updates/check`, `POST /api/updates/apply`, `POST /api/updates/rollback`, `PUT /api/updates/settings` |
| Health | `GET /api/health`, `POST /api/health/run`, `PUT /api/health/settings` |
| Discarded | `GET /api/discarded`, `DELETE /api/discarded`, `POST /api/discarded/unblock`, `GET/PUT /api/discarded/settings` |
| Settings | `GET/PUT /api/settings`, `PUT /api/settings/password`, `GET /api/dashboard`, `GET /api/export`, `POST /api/import` |

Every request body is validated; errors come back in a structured form the UI can show.

</details>

---

## Moving from Notifiarr

The hub replaces Notifiarr's notification setup. It does not replace TRaSH Guides sync or library reports, so leave those running if you use them.

<details>
<summary>Cutover steps</summary>

1. Create a test Discord channel (or one `#hub-test`) and route the hub there first.
2. Add each service's hub webhook as a second connection, leaving the Notifiarr one enabled.
3. Compare messages for a few days: same events arrive, nothing missing, formatting acceptable.
4. Move the route to the real channel and disable the Notifiarr connection for that service.
5. When all services are moved, keep Notifiarr installed but idle for a week, then remove the notification setup.

</details>

---

## Development

<details>
<summary>Repository layout</summary>

```text
notify-hub/
  README.md
  CLAUDE.md
  PLAN.md
  TODO.md
  scripts/           create-lxc.sh, install.sh, setup-tunnel.sh, launcher.sh, notify-check.sh
  adapters/          _template.js, copied to the data folder on first run
  .github/workflows/ ci.yml, release.yml
  .github/assets/    logo, README banner, social preview
  package.json
  server/
    migrations/      numbered SQL migrations, run on start
    src/
      index.ts
      config/
      db/            schema and queries
      ingest/        routes for /hook, body parsing, auth
      adapters/      built-in adapter files, same format as yours
      core/          standard message types, renderer, router
      queue/         worker, retry, rate pacing
      discord/       bot client, channel sync, sender
      api/           admin routes for the UI
      security/      crypto, sessions, redaction
    test/
      fixtures/      captured payloads per source
  web/
    public/          favicon and app icon
    src/
      pages/
      components/
      lib/
  shared/            Zod schemas and types used by both
  docs/              screenshots
```

</details>

<details>
<summary>Run and test</summary>

Copy `.env.example` to `.env` and set `APP_SECRET` (the file shows a command that generates one). The local database goes in `./data`.

```bash
npm install
npm run dev        # hub on http://localhost:8080, restarts on changes
npm run dev:web    # web UI with hot reload on http://localhost:5173, API calls go to the hub
npm test
npm run lint
npm run format     # Prettier
npm run build      # compiles to dist/; npm start runs the build
```

Open the web UI and follow the first-run setup: admin account, bot token, server, and a test channel. After `npm run build`, the hub on port 8080 also serves the built UI.

Database changes: edit `server/src/db/schema.ts`, then run `npm run db:generate -w @notify-hub/server` to write the next numbered migration into `server/migrations/`. Migrations run when the hub starts.

TypeScript strict mode on Node 22 LTS; Fastify, discord.js v14, SQLite through better-sqlite3 and Drizzle, React with Vite and Tailwind, Zod, pino, and Vitest.

</details>

<details>
<summary>Conventions</summary>

- Every adapter has a fixture file and a test before it is considered done.
- Database changes go through numbered migrations.
- Settings live in the database; the only environment variables are the ones listed under Install.
- Secrets are never logged; stored payloads pass through the redaction function.
- Code comments are concise and only describe what the code does.
- Small commits, one phase per branch.

</details>

<details>
<summary>Releases</summary>

Push a version tag such as `v0.1.0` (a tag with a suffix, such as `v0.2.0-beta.1`, becomes a pre-release). The release workflow runs lint and tests, sets the package version from the tag, builds, installs production dependencies, and attaches `notify-hub-<tag>.tar.gz` and its `.sha256` checksum to a GitHub release. `ci.yml` runs lint, type checks, tests, and shellcheck on every push.

```bash
git tag v0.1.0
git push origin v0.1.0
```

The workflow needs Read and write workflow permissions (repository Settings, Actions, General).

</details>

---

## Roadmap

Planned features, each with a scope and a done-when condition, are listed in [TODO.md](TODO.md): heartbeat monitoring, mute and snooze, grouping and digests, phone push, deduplication, quiet hours, slash commands and buttons, in-place status messages, acknowledge and escalate, multiple outputs, Home Assistant, templates, metrics, a command-line helper, configuration in git, reports, and multiple users.

## License

MIT. See [LICENSE](LICENSE).
