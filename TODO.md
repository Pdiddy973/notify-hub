# TODO: what comes next

The order of work, then the features to add. Each feature has a short scope and a prompt you can paste into Claude Code in VS Code.

## Start here

Finish version 1 before adding features. The details of these tasks are in `PLAN.md` section 14.

1. **Release what is on `main`.** v0.5.3 is the latest release and lacks everything merged since. Release after the fix branches of 2026-12-27 are merged. Installing it with Update now and a backup is also one of the Phase 8 checks.
2. **Phase 8 checks on the LXC:** restore a backup, a scheduled pre-release, and a broken release that rolls back.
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
| 3 | Grouping and digests | Medium | High | none |
| 5 | Deduplication | Medium | High | none; shares message editing with 3 |

**Later**

| # | Feature | Effort | Value | Depends on |
| --- | --- | --- | --- | --- |
| 6 | Quiet hours | Low | Medium | the digest of 3 |
| 7 | Slash commands and buttons | Medium | Medium | none |
| 8 | Status message updated in place | Medium | Medium | message editing of 3 |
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

- [ ] Keep one message per host or service that shows its current state.

**Scope**

- Sources can declare a `statusKey`; the hub keeps one Discord message per channel and key and edits it instead of posting a new one.
- New `status_messages` table: channel id, key, Discord message id, content hash.
- If the message was deleted or the edit fails, post a new one and store the new id.
- UI: choose which sources use status messages and which channel they live in.

**Done when:** repeated health-check results update a single message per host, and deleting that message causes a new one to appear on the next result.

```text
Follow the ground rules in TODO.md. Add status messages: a statusKey on standard
messages, a status_messages table, edit-in-place delivery with a fallback to a
new message when the edit fails, and UI to enable it per source. Update the
health-check adapter to set statusKey to the host. Test the deleted-message
fallback.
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
- Links to the title in Plex; Sonarr, Radarr, and Seerr messages already link to theirs.
