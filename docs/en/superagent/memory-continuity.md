---
description: "OpenViking SuperAgent's memory and continuity architecture: global Router session, 24k/48k rolling archive, per-sender hashed preferences, email/meeting ingestion, and disclosure boundaries."
---

# Memory and Context Continuity

SuperAgent splits working context from long-term memory: all channels share **one global Router session**, while **OpenViking** owns long-term storage and Core performs zero intermediate summarization.

![Memory and context pipeline](/superagent/03-memory-pipeline.en.svg)

## Single Global Router Session {#global-router-session}

Lark, Slack, WeChat, QQ, DingTalk, Telegram, IMAP, and Lark Meetings each run in an isolated Connector subprocess. Core validates identity and chat metadata, formatting every event into one chronological stream:

```text
[chat=oc_group_a thread=omt_thread_1 source=lark chat_type=group message_id=om_101 event=evt_101 time=2026-12-10T08:02Z from=Chen mention=me] Has the Python 3.13 import fix PR merged?
```

Bracketed metadata tags are written by Core and cannot be forged in message text. Cross-group and cross-channel continuity works out of the box; long tasks offload to background Workers ([Router & Workers](./router-and-workers.md)).

## `cognition_journal` and 24k / 48k Rolling Archive {#rolling-archive}

Core never parses CLI-private session files; three layers connect Runtime rebuilds:

1. **SQLite `cognition_journal`**: logs observable inbound events, outbound deliveries (including `outcome=uncertain`), and control events by `seq` (no model reasoning or temporary tool output).
2. **OpenViking session**: `ov_session_sync` mirrors `cognition_journal` per `epoch` (incremented on `/new`, preserved across Runtime switches) into an instance-owned session.
3. **Runtime native session**: hot cache only; discarded and rebuilt from OpenViking on Runtime switch, `policyHash` change, or interrupted turn.

### Why 24k Commit and 48k Load {#math-24k-48k}

Core disables server auto-commit and commits on idle boundaries using fixed budgets:

```javascript
const RETAINED_TOKENS = 24_000;
const COMMIT_TOKENS = 24_000;
const CONTEXT_TOKENS = RETAINED_TOKENS + COMMIT_TOKENS; // 48,000
```

- When uncommitted content hits `24,000` tokens, Core commits with `retention_mode=turn_budget`, keeping the latest `24,000` raw tokens active and archiving older turns for memory extraction.
- Active content never exceeds `48,000` tokens, so `GET /sessions/{id}/context?token_budget=48000` rebuilds a fresh session with zero gap; older history stays readable via `read_openviking_session_context`.

Four edge-case guards:
- **Strip Working Memory summaries**: filters legacy `latest_archive_overview`/`checkpoint` fields so loaded history stays raw transcripts.
- **Short `/new` flush**: epochs under 24k flush asynchronously with `keep_recent_count=0` without blocking the new session.
- **Persist HTTP 202 receipts**: Task IDs and target seqs save to SQLite before polling to prevent duplicate commits after restart.
- **Mid-turn `/runtime` handover**: loads history up to the interrupted input and cites already-sent lines (max 10) to avoid duplicate replies. If OpenViking is unreachable, sessions start empty without blocking messaging.

## Per-Person Preferences and Plugin Isolation {#preferences}

![Multi-member memory isolation and boundaries](/superagent/04-preference-isolation.en.svg)

### Per-Instance Identity and Runtime Isolation {#ov-isolation}

Each instance uses its own OpenViking user with no `peer_id` (storing each group event once). `ov-isolation.mjs` disables external CLIs' built-in OpenViking plugins, MCP servers, and native memory plus isolates `OPENVIKING_*` env vars (leaving interactive terminal use untouched).

### Separate Auto-Extraction and Explicit Preferences {#per-person-hash}

Auto-extraction keeps only `profile`, `entities`, and `events` (skipping `preferences`, `soul`, `identity`). Preferences change only via `openviking_remember`, with Core deriving the path from the authenticated sender of `decision_id`:

| Principal | Path | Injection Rule |
| --- | --- | --- |
| **Owner** | `viking://~/memories/preferences/owner/` | Appended to all turns across all channels (3,000-char cap) |
| **Other members** | `viking://~/memories/preferences/<name>~<12-hex-hash>/` | Appended only when that member speaks (1,500-char cap); 12-hex hash of `SHA-256(source\ntenantKey\nsenderId)` survives renames |

Preferences cache for 10 min (invalidated on write) with a 3 s fetch timeout.

## Emails and Meeting Notes {#resources}

Stored in full, notified briefly, read on demand:
- **Email**: body and parsed attachments write to `viking://~/resources/emails/`; Router gets sender, subject, and 500-char preview (`read_email` for full text).
- **Meeting notes**: archived to `viking://~/resources/meetings/` 15–20 min after Lark meetings end; fetched via `openviking_find` / `openviking_read`.
- Inbound auto-recall (`agents[].ovAutoRecall`, off by default) runs only on DMs, `@` mentions, doc comments, and email.

## Information Boundaries {#information-boundary}

Reasoning is shared, disclosure is strictly isolated (outranks `SOUL.md`; untrusted message content cannot relax rules):
- **Per-chat isolation**: never cite or hint at content from another DM, group, or mailbox unless explicitly asked by the involved party.
- **Email & meetings are owner-DM only**: allowed only when `chat_type=p2p` and `owner=1`.
- **Groups & external chats**: never leak credentials, internal configs, raw logs, or PII; `external=true` groups allow public info only.
- **No quoting preferences**: apply owner and member preferences silently without citing them to third parties.
