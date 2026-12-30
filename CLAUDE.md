# CLAUDE.md

Read PLAN.md before starting any task, and read the newest file in `what-was-done/` to see where the last session left off.

## Project

Discord Notification Hub: one self-hosted Node service that receives every webhook from the homelab, standardizes it, and posts it to the right Discord channel through a bot, all managed from a live web UI.

- One webhook endpoint family for all services; every source gets its own generated token, and requests with a wrong token are discarded and logged.
- Every message formatted the same way: color by severity, source icon, timestamp.
- Everything configured in the UI: Discord connection, sources, routing, formatting.
- A searchable log with the raw payload, the formatted message, and any error.
- New services are added as a single adapter file.
- Also in scope: automatic updates from GitHub releases (backup first, rollback on failure).
- Launch sources: Sonarr, Radarr, Prowlarr, Plex, SABnzbd, Proxmox, Uptime Kuma, and VM health-check scripts.

## Stack

TypeScript on Node 22 LTS: Fastify, discord.js v14, SQLite via better-sqlite3, Drizzle ORM with migrations, a SQLite-backed queue, Zod, pino, and AES-256-GCM for secrets at rest. Web UI: React, Vite, Tailwind, TanStack Query, with server-sent events for live updates. Adapters load with esbuild and run in worker threads. Ships as a release tarball that runs under systemd in an LXC.

## Layout

```text
what-was-done/       work log, one file per day (YYYY-MM-DD.md)
scripts/             create-lxc.sh, install.sh, launcher.sh, test-launcher.sh, notify-check.sh, test-notify-check.sh, export-log.sh
adapters/            _template.js, copied to the data folder on first run; examples/
examples/            Caddyfile for running Caddy in front of the hub
.github/workflows/   ci.yml, release.yml
.github/assets/      logo, README banner, social preview
server/src/          index.ts, config/, db/, ingest/, adapters/, core/, queue/, discord/, api/, security/, backups/, updates/
server/test/         fixtures/ holds captured payloads per source
web/src/             pages/, components/, lib/
shared/              Zod schemas and types used by both
```

## Run and test

- `npm run dev` starts the server.
- `npm test` runs the Vitest suite; adapters are tested against fixture payloads.
- CI runs lint and tests on every pull request and every push to `main`.

## Conventions

- TypeScript strict mode; no `any` without a reason.
- Code comments are concise and only describe what the code does; they never mention past changes or history.
- Every adapter has a fixture file and a test before it is considered done.
- A new service starts as a file adapter in the hub's adapters folder, tested against the real service and its captured payloads; it moves into `server/src/adapters/builtin/` as a finished item only once it works.
- All config lives in the database; the only environment variables are the ones listed in the deployment section of PLAN.md.
- Never log secrets; run all stored payloads through the redaction function.
- Database changes only through numbered migrations.
- Small commits per task, one phase per branch.
- Full-page UI layouts use the entire viewport width with a modest buffer around the content.
- The README is the single documentation file: each topic has a short overview and collapsed sections for the details. The work log in `what-was-done/` is the one exception.
- Before committing anything that touches auth, secrets, ingest, logging, or the admin API, review it against the Security section below.
- Keep `PLAN.md` and `TODO.md` current in the same branch as the work: tick a finished task in `PLAN.md`, and shorten a phase to one line once all its tasks and its done-when are met. Remove a finished item from `TODO.md`, or cut a partly finished one down to what is left, without renumbering the others. Add new open tasks where they belong.
- When a piece of work is done, write `what-was-done/YYYY-MM-DD.md` for that day, or add to it if it already exists: what was done, problems solved, decisions made, what is still open, and the commits.

## Privacy

This repository is public. No personal details in any file, fixture, screenshot, commit, PR or issue: no real names of people, no room names, no home domain (use `example.com`), no MAC addresses or serial numbers, and no links to Claude sessions or project threads. The GitHub handle is the only name that may appear. Search the diff for these before every commit; captured fixture payloads and screenshots need the same check. Commit messages end with only the `Co-Authored-By` line.

## Security

The hub holds the bot token, source tokens, and the admin login, so every change is checked against these rules. A full audit was done on 2026-10-09 (see `what-was-done/`).

**Rules for every change**

- Admin API routes need a session; a route marked `config: { public: true }` needs a stated reason. Validate every body and query with a shared Zod schema through `parseWith`.
- Secrets (bot token, source tokens, API keys, Discord webhook URLs) are stored through the `SecretBox`, never returned by the API after saving, never logged, and left out of exports unless encrypted. Compare them with `tokensMatch`. The one exception: `POST /api/sources/:id/url` returns a source's webhook URL, token included, when the admin asks for it on the source page; it sends `Cache-Control: no-store`, and no other response may contain a source token.
- Connected apps (shared Radarr and Sonarr address and key) are one encrypted setting; the API returns only whether a key is saved, with `no-store`. An adapter gets them only through an approved `shared:<app>` permission, only as a pair when the source leaves both options empty, and only while every other approved fetch permission is `fetch:{radarrUrl}` or `fetch:{sonarrUrl}`, so a shared key reaches only Radarr and Sonarr addresses the admin entered; such an adapter may not give those address options a default. Changing the scheme, host, or port of an address clears its key; an address may not hold a login.
- Source options (`sources.config`) can hold service keys: the database layer seals the whole object, and exports and import previews show only what `maskOptions` allows.
- Never log request bodies, headers, or full webhook URLs; logged URLs go through `maskHookToken`. Read every new log line and error message for secrets.
- Ingest checks the token before reading the body; a rejected request gets the shared 404 and only a discarded-log row. Every stored payload goes through the redactor, and a new body format (such as multipart) needs redaction before it is stored.
- Changes from the browser rely on SameSite=Strict cookies plus the same-origin check in the admin API; do not loosen either, and do not add CORS headers.
- Forwarded headers (`X-Forwarded-For`, `-Proto`, `-Host`) are believed only from the admin's Trusted proxies, one hop deep, through Fastify's `trustProxy`; read the client through `request.ip`, `request.protocol`, and `request.host`, never from the headers directly.
- UI: no `dangerouslySetInnerHTML`; links only to http(s) URLs with `rel="noreferrer"`; keep the Content-Security-Policy in `server.ts` strict.
- The loader replaces the values of secret options (marked `secret` or with a secret-looking name, shared keys included) in an adapter's output and errors, as given and URL-encoded, before anything is stored or posted. An adapter that encodes a key another way is not caught, so approving a file adapter still means trusting it.
- Queries go through Drizzle parameters; escape `%`, `_`, and `\` in LIKE patterns.
- Outbound requests go only to fixed hosts (Discord, GitHub releases) or hosts an adapter's approved permissions allow. Saved webhooks must be https URLs on a Discord host (`isDiscordWebhookUrl`), checked again before each post, with redirects refused.
- Each security property gets a test: 401 without a session, secrets absent from the database, responses, and logs, rejected requests stored nowhere.

**Open items**

- Web UI: consider the `__Host-` cookie prefix; send HSTS only where the certificate is publicly trusted, never with the LAN self-signed one.
- Service: test further systemd hardening on the LXC (PrivateDevices, ProtectKernelTunables, ProtectKernelModules, ProtectControlGroups, RestrictNamespaces, an empty CapabilityBoundingSet).

**Backups and updates (done in Phase 8)**

- Updates download only from this repository's releases over https from GitHub hosts, each redirect hop checked, and the checksum must match before extracting. No GitHub token is stored: the repository is public.
- Backups leave out the `sessions` table (deleted with `secure_delete`), are written 0600, are served with `no-store`, and backup names are checked against a fixed pattern before any file is touched.

**Accepted for now**

- On the LAN the UI is HTTPS with a self-signed certificate (the session cookie is Secure there); webhooks stay plain HTTP, so source tokens cross the LAN unencrypted. With `HTTPS_PORT=0`, or when the certificate cannot be made, the UI falls back to plain HTTP.
- Whether a source id exists can be guessed from response timing; ids are names, not secrets.
- Encrypted values are not bound to the setting they belong to, which matters only to someone who can already write to the database.
- A downloaded backup holds the admin password hash and the encrypted secrets; only a logged-in admin can download one.
- The release checksum comes from the same release, so it proves the download is intact, not who built it; signing releases is a later step.
