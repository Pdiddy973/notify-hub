# TODO: what comes next

The order of work, then the features to add. Each feature has a short scope and a prompt you can paste into Claude Code in VS Code.

## Start here

Finish version 1 before adding features. The details of these tasks are in `PLAN.md` section 14.

1. **Phase 8 checks on the LXC:** restore a backup, then switch the update channel to pre-release so a scheduled run can apply the next `-beta.N`, and last a deliberately broken pre-release that rolls back and restores the database. The next stable release also shows the prune step at work.
2. **Game server adapter:** in use since 2026-12-29; confirm the nightly restart, update, and backup events arrive as expected for a few nights.
3. **Captured fixtures and README screenshots** (Phases 5 and 7), in any order.

## How to use

1. Pick an item and create a branch named `feature/<name>`.
2. Start a new Claude Code session in the repo.
3. Paste the item's prompt. It already tells Claude to follow the ground rules below.
4. Review the diff, run the tests, and merge. The branch also removes the finished item from this file and from the priority table.

Dependencies are noted per item; do those first.

## Ground rules (apply to every prompt)

- Read `CLAUDE.md`, `PLAN.md`, and `README.md` before starting.
- One feature per branch, in small commits.
- Database changes only through a new numbered migration.
- Settings live in the UI and the database; add an environment variable only if there is no alternative.
- Add tests, with fixtures wherever payloads are involved.
- Never log or store secrets; run stored payloads through the redaction function.
- Code comments are concise and describe only what the code does.
- Update the matching section of `README.md` if setup or user-facing behavior changes.
- Stop when the done-when condition is met, and list what changed.

## Priority order

**Next**

| # | Feature | Effort | Value | Depends on |
| --- | --- | --- | --- | --- |
| 18 | Adapter catalog: add, remove, paste, and setup guides | Medium | High | none |
| 8 | Status message updated in place | Medium | High | none; builds the message editing that 5 and 3 reuse |
| 5 | Deduplication | Medium | High | message editing of 8 |
| 3 | Grouping and digests | Medium | High | message editing of 8 |

**Later**

| # | Feature | Effort | Value | Depends on |
| --- | --- | --- | --- | --- |
| 6 | Quiet hours | Low | Medium | the digest of 3 |
| 7 | Slash commands and buttons | Medium | Medium | none |
| 12 | Body, field, and per-route templates | Low | Low | none |
| 13 | Metrics endpoint | Low | Low | none |
| 16 | Daily or weekly report | Low | Low | the digest of 3 |

---

## 3. Grouping and digests

- [ ] Merge bursts into one message, with an optional daily summary.

**Scope**

- Per-source settings: grouping window (seconds), group key (for example series name), and maximum items.
- Messages with the same key inside the window are held, then sent as one embed listing the items; the first Discord message is edited as new items arrive, up to the maximum.
- Optional daily digest: a scheduled job posts counts and highlights per source.
- Held messages stay in the log with status `grouped` and a link to the group.

**Done when:** 20 Sonarr import events within 30 seconds produce one embed.

```text
Follow the ground rules in TODO.md. Add grouping: per-source window, group key,
and max items; hold matching messages in the queue and send one combined embed,
editing it as items arrive; mark held messages as grouped and link them to the
group in the message detail page. Add an optional daily digest job. Test with a
burst of 20 Sonarr fixtures.
```

## 5. Deduplication

- [ ] Collapse identical repeated alerts into one message with a count.

**Scope**

- Fingerprint is source plus the message `key`, or a hash of title and body when there is no key.
- Within a window (default 10 minutes) repeats are not sent; the original embed is edited to show a count, for example "x3 in the last 10 min".
- Suppressed repeats are logged with status `suppressed`.
- Per-source on/off and window setting in the UI.

**Done when:** the same error sent five times in a minute posts once and shows a count of 5.

```text
Follow the ground rules in TODO.md. Add deduplication: a fingerprint from source
plus key (or hash of title and body), a per-source window, suppression of
repeats with status suppressed, and editing the original Discord message to
show a repeat count. Add the settings to the source page. Test the window
boundary and the count edit.
```

## 18. Adapter catalog: add, remove, paste, and setup guides

- [ ] Choose adapters in the web UI: add the repository's adapters you want, remove the rest, and paste in your own.

Today every built-in adapter is always loaded, an additional one (such as `game-server.js`) is copied into the adapters folder by hand, and an adapter's only how-to is its one-paragraph `help`.

**Scope**

- **Catalog:** the Adapters page gets an **Add adapter** list of every adapter that ships in the repository: the built-in ones and those in `adapters/additional/`, which the release tarball already carries. Each entry shows its name, what it is for, and its events.
- **Added and removed:** the hub keeps the list of added adapters in the database. Only added adapters are offered when creating a source. Removing one is refused while a source uses it, like a webhook a rule sends to. A migration adds every built-in adapter on existing hubs, so nothing changes for them; a fresh install starts with the built-in ones added and none of the additional ones.
- **Updates:** a repository adapter comes with its release, so an update brings its new version; a removed one stays removed.
- **Paste your own:** an **Add your own** dialog takes the code of one adapter file. It is checked before anything is saved: it loads in a worker like any file adapter, its `id` is not taken by another adapter, its samples run, and the result is shown. On save it is written to the adapters folder under a name made from its `id` and checked against a fixed pattern, so it cannot point outside the folder. Its permissions still need approval on the Adapters page, as for a copied file. Edit and Remove work the same way, and a hand-copied file keeps working.
- **Setup guide:** a repository adapter can declare `setup`: numbered steps, copyable snippets (a webhook body, a script, a config block), and links. The adapter page and the new source page show it. Text is plain, with no HTML; links only to http(s) URLs, with `rel="noreferrer"`. Write one first for the game server, with the script that posts its events, then the Proxmox body template and the health-check script, which today live in the README.
- **Backups:** adapter files are not in backups today. Add the adapters folder to backups and restores, so a pasted adapter is not lost.

**Security (review against `CLAUDE.md` before merging)**

- Pasting means a logged-in admin can now run new code on the server without access to its files. It runs in the same worker sandbox as a file adapter, and `fetch` still reaches only approved hosts; state this in the README and the Security section.
- The paste route needs a session, a Zod schema with a size limit, and the same-origin check; the code is never logged, and an error never echoes it back.

**Done when:** a fresh hub offers the game server adapter under Add adapter, adding it shows its setup guide with the script, a source for it receives a sample, removing Sonarr is refused while a Sonarr source exists, and a pasted adapter loads, survives a restart, and comes back after a backup restore.

```text
Follow the ground rules in TODO.md. Add an adapter catalog to the Adapters page:
list every adapter in the repository (built in and adapters/additional), keep
the added ones in the database (a migration adds all built-in ones on existing
hubs), offer only added adapters for new sources, and refuse to remove one a
source uses. Add an "Add your own" dialog that checks pasted adapter code in a
worker, runs its samples, and saves it to the adapters folder under a name
checked against a fixed pattern; permissions still need approval. Add an
optional `setup` field to the adapter interface (steps, snippets, http(s)
links, plain text only) and show it on the adapter and new source pages; write
one for the game server adapter with its script. Include the adapters folder in
backups. Test the path check, the size limit, the removal refusal, and a 401
without a session.
```

## 6. Quiet hours

- [ ] Hold low-priority messages at set times.

Mentions per severity already work: a routing rule can match a severity and mention a role.

**Scope**

- Route-level schedule: days, start and end time, timezone.
- Action during quiet hours: hold, drop, or downgrade; held messages are released as one digest when quiet hours end.
- Errors can be set to always deliver.

**Done when:** info messages sent overnight arrive as one digest in the morning, while an error posts immediately.

```text
Follow the ground rules in TODO.md. Add quiet hours to routes: schedule,
timezone, action (hold, drop, downgrade), always-deliver errors, and a release
digest. Test the schedule logic across midnight and a daylight saving change.
```

## 7. Slash commands and buttons

- [ ] Control the hub from Discord.

**Scope**

- Register guild slash commands on start: `/status` (health checks, queue depth, last message per source), `/last <source> [count]`, `/mute <source> <duration>`, `/unmute <source>`, `/resend <id>`.
- Limit commands to a configured admin role; replies are ephemeral.
- A small button framework with a typed `customId` format, used first for Retry and Mute 1h buttons on error messages.
- Interactions go through the bot module, which calls the backend API only.

**Done when:** `/status` shows live data, and the Mute 1h button on an alert creates a mute.

```text
Follow the ground rules in TODO.md. Add Discord slash commands (/status, /last,
/mute, /unmute, /resend) restricted to an admin role, with ephemeral replies, and
a button framework with a typed customId. Add Retry and Mute 1h buttons to error
embeds. The bot must call the backend through its API only. Test with mocked
interactions.
```

## 8. Status message updated in place

- [ ] Keep one Discord message per server or service that shows its current state, edited in place instead of posted again.

The first user is a game server status panel: players online, uptime, CPU and memory, refreshed every few minutes in one message that never scrolls away. Health checks can use it next. This item builds message editing, which 5 and 3 then reuse.

**Hub: what changes**

- **`statusKey` on standard messages.** An optional string in `standardMessageSchema` (`shared/src/message.ts`), set by the adapter. A message with a `statusKey` is a status update: the hub edits the message it last posted for that source, key and destination, and posts a new one only when there is none yet.
- **Separate from `key`.** Status updates skip the state tracking that `key` drives: no `onlyChanges` filtering, no "Previously" or "Ongoing for" fields, no reminders. A message never has both. They still count for the source's heartbeat, so a status that stops arriving raises the usual silence alert.
- **Migration `0010_status_messages`.** A `status_messages` table with source id, status key, destination (a channel id or `webhook:<id>`), Discord message id, a hash of the last embed and content, and the update time; primary key on source, status key and destination, deleted with its source. `deliveries` gets a nullable `status_key` column, so the worker knows a job is a status update.
- **Editing in the senders.** `DiscordSender` gets `edit(destination, messageId, embed, content?)`:
  - Bot: `channel.messages.edit(messageId, { embeds, content, allowedMentions })`.
  - Webhook: `PATCH {url}/messages/{messageId}` with the same body as a post. A webhook can edit only its own messages. The same `isDiscordWebhookUrl` check runs before each edit, redirects are refused, and the URL never appears in an error or a log line (`maskHookToken`). 429 handling is shared with `post`. Unlike a post, an edit that times out is safe to send again, so it is marked retryable.
- **Delivery (`createBot().deliver`).** For a job with a status key:
  1. Look up the stored message for source, key and destination.
  2. If the embed and content hash equal the stored hash, finish the delivery as `unchanged` without calling Discord.
  3. If a message is stored, edit it. Discord's Unknown Message (404, code 10008), or a webhook that cannot edit it, means the message was deleted or posted by something else: post a new one.
  4. If nothing is stored, post a new one.
  5. Store the message id and hash.
- **Only the newest update counts.** When the worker claims a status delivery, older queued deliveries for the same source, key and destination are marked `superseded`. After the bot was offline, one edit is sent, not a backlog.
- **Routing is unchanged.** Rules pick destinations as usual, so a rule on event `status` can put the panel in its own channel. A status update that a later rule moves to a different destination posts a new message there; the old one stays as it was and is listed on the source page.
- **Mentions.** Status updates are sent without content mentions, even if the rule has some, so a refresh never pings anyone.
- **The log.** Each update is a message row, about 288 a day for a 5-minute status, kept for the retention period (30 days by default). Unchanged and superseded updates are logged with those statuses, and the log's status filter can hide them. If the volume is a problem, add a separate, shorter retention for status updates in a later step.
- **UI.** The source page lists its status messages: key, destination, last update, and a link to the Discord message. **Post again** deletes the stored row, so the next update posts a fresh message, for example after moving the panel to another channel.

**Game server adapter (`adapters/additional/game-server.js`, version 2)**

- New event `status`, with `statusKey` = `host|game|server|status` and no `key`. The hook's `message` holds the state: `online`, `starting` or `offline`.
- Title: "Valheim: online" (or starting, offline). Severity: success when online, info when starting or offline, warning when the hook sends `warn` (for example high memory). Fields from `details` as now, such as Players `3 / 10`, Up for, CPU, Memory, Load, Disk free, Last backup, Version, Build and Mods.
- A sample and the line in `help` and `events`. The other events stay as they are.

**Game server side (in the homelab repository, not here)**

- `game-notify status UNIT`, run by a systemd timer every 5 minutes, posts the `status` event through the same source URL as the other events. A stop and a finished start also run it at once, so the panel turns offline and online without waiting for the timer.
- Players, server name and version come from a Steam A2S_INFO query on the query port (game port + 1; for Valheim 2457, which answers only with crossplay off), with a small Python helper that handles the challenge reply and a 2-second timeout. A server that does not answer while systemd says it is running shows as `starting`.
- CPU from the change in the service's `CPUUsageNSec` since the last run, memory from `MemoryCurrent`, plus the host's load average, free disk on the install and backup folders, the last backup's time and size, and up time from `ActiveEnterTimestamp`.
- Runs as the game's user, with the `systemd-journal` group to read the version from the log. The interval and the query port are host variables.
- In the hub: a rule for the Game server source and event `status` to the panel channel, placed before the rule for its other events, with "continue matching" off.

**Open questions**

- Interval: 5 minutes, or 1 to 2 for a livelier panel?
- Player names: A2S_PLAYER often returns empty names for Valheim. Worth trying, or counts only?
- One panel per game server, or one message for all of them? One per server fits `statusKey` as described; one for all would need the hook or a digest to merge them.

**Done when:** a game server's status updates one message every interval; the message turns offline within a minute of a stop; deleting it in Discord makes the next update post a new one; a queue of updates built up while the bot was offline sends one edit; an unchanged update makes no Discord call; and the same works through a saved webhook. Tests cover the deleted-message fallback, the hash skip, superseding, a webhook edit with a 429, and that the webhook URL is in no log line or error.

```text
Follow the ground rules in TODO.md and item 8 of TODO.md. Add status messages:
an optional statusKey on standard messages that skips key state tracking; a
status_messages table and a status_key column on deliveries in migration 0010;
edit() on the bot and webhook senders (PATCH for webhooks, URL checked and never
logged); delivery that edits the stored message, posts a new one when Discord
answers Unknown Message, skips Discord when the embed hash is unchanged, and
supersedes older queued updates for the same key and destination; no mentions
on status updates; and a list of status messages with "Post again" on the source
page. Then add the status event with a statusKey to the game server adapter
(version 2) with a sample. Test the deleted-message fallback, the hash skip,
superseding, a webhook edit with a 429, and that no log line holds a webhook URL.
```

## 12. Body, field, and per-route templates

- [ ] Customize bodies and field values per source, and every template per route.

The Formatting page already sets a title with placeholders, and which fields show, per source.

**Scope**

- Handlebars (no code execution) templates over the standard message, for the body and field values of a source.
- Templates per route for title, body, and fields; route templates win.
- Existing title placeholders keep working.
- Live preview on the Formatting page using a saved sample.
- Safe fallbacks: a template error falls back to the default render and logs the error.

**Done when:** changing a template changes the embed for the next message, and a broken template never blocks delivery.

```text
Follow the ground rules in TODO.md. The Formatting page already has a title with
placeholders and a field layout per source; keep both working. Add Handlebars
templates for the body and field values on sources, and for title, body, and
fields on routes, with route templates taking priority, a live preview using
saved samples, and a safe fallback to the default render on any template error.
Disable helpers that could run code. Test the fallback.
```

## 13. Metrics endpoint

- [ ] Expose Prometheus metrics for Grafana.

**Scope**

- `GET /metrics`, with an optional bearer token.
- Metrics: `messages_received_total{source}`, `deliveries_total{status}`, delivery latency histogram, `queue_depth`, `last_message_timestamp{source}`, `health_check_status{check}`.
- A Metrics section in `README.md` with a Prometheus scrape example, and a starter Grafana dashboard JSON.

**Done when:** Prometheus scrapes the endpoint and the dashboard shows queue depth and per-source counts.

```text
Follow the ground rules in TODO.md. Add GET /metrics in Prometheus format using
prom-client, with an optional bearer token setting. Add the listed metrics, a Metrics section in README.md, and a starter Grafana
dashboard JSON. Test that a wrong token is refused.
```

## 16. Daily or weekly report

- [ ] Post a summary of activity and failures on a schedule.

**Scope**

- Reports table: name, cron expression, timezone, channel, included sections.
- Sections: counts per source, failures, silent sources, busiest hour, top repeated errors.
- Settings page with a Send now button.

**Done when:** a configured weekly report posts at the right time with correct counts.

```text
Follow the ground rules in TODO.md. Add scheduled reports: a reports table, a
scheduler using cron expressions with a timezone, summary queries over messages
and deliveries, an embed renderer, and a settings page with Send now. Test the
queries against seeded data.
```

---

## Parking lot

Smaller ideas that are not yet scoped:

- Discord threads per incident or per source.
- A Test button on the Connected apps page; the source page's Test buttons already test the shared values.
- Links to the title in Plex; Sonarr, Radarr, and Seerr messages already link to theirs.
