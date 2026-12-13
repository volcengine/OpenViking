---
description: "Memory and context architecture in OpenViking SuperAgent: single global Router session, cognition_journal sync, 24k commit and 48k raw load, sender-hash preference isolation, email/meeting ingestion, and information boundaries."
---

# Memory and Context Continuity

> **Applies to**: OpenViking SuperAgent `v0.5.8-final-preview` (`superagent/`).

Connecting a local coding agent to multiple chat platforms exposes two continuity failures. Splitting sessions per group or per platform breaks cross-channel context: a bug investigated in a Feishu engineering group in the morning disappears when someone follows up in a WeChat DM at night. Compressing older turns with intermediate daemon summaries preserves continuity briefly, but version numbers, error traces, timings, and provenance degrade after several compression cycles.

OpenViking SuperAgent separates working context from durable memory: all channels share one global Router session, while OpenViking manages long-term storage and archival without daemon-side summary compression.

![Memory and context pipeline: multi-channel events enter the single global Router session and cognition_journal, mirror per epoch to OpenViking, trigger turn_budget commit at 24k uncommitted tokens retaining 24k active raw turns, and load up to 48k raw tokens on runtime switch or session rebuild](/superagent/03-memory-pipeline.en.svg)

## Single Global Router Session {#global-router-session}

Feishu, Slack, WeChat, QQ, DingTalk, Telegram, IMAP email, and Feishu meeting notes each run in an isolated Connector subprocess so an expired token or reconnect in one channel does not disrupt others.

Normalized events from every Connector are authenticated by Core for sender identity and conversation type, formatted into a single tagged line, and fed in arrival order into one global Router session:

```text
[chat=oc_group_a thread=omt_thread_1 source=lark chat_type=group message_id=om_101 event=evt_101 time=2026-12-10T08:02Z from=Alice mention=me] Did the Python 3.13 import fix PR merge?
```

All bracketed tags (`chat=`, `thread=`, `source=`, `chat_type=`, `owner=1`, `external=true`) are written by Core from authenticated metadata; message bodies cannot alter them.

Sharing one global session makes cross-group and cross-platform follow-up work by default. If the agent locates a Python 3.13 `imghdr` removal in a Feishu engineering group at 3 PM and submits a fix PR, asking "did that fix merge?" in a WeChat DM at 8 PM finds the context directly in working memory. The trade-off of a single session is single-threaded execution, which is resolved by offloading slow work to background Workers (see [Router and Worker Scheduling](./11-router-and-workers.md)).

## `cognition_journal` and 24k / 48k Rolling Archival {#rolling-archive}

Switching runtimes (for example from Claude Code to Codex) or running `/new` still resets the underlying CLI session. Core avoids parsing proprietary CLI session files and avoids writing local summaries by layering three components:

1. **SQLite `cognition_journal` (sync source)**: Records observable events ordered by `seq`—accepted inbound messages, outbound deliveries linked 1:1 with `outbox` (including `outcome=uncertain`), and control events. Internal reasoning traces and ephemeral tool output are excluded.
2. **OpenViking session (durable history and extraction)**: `ov_session_sync` mirrors `cognition_journal` line by line into an OpenViking session owned exclusively by this instance. Human turns map to `user` messages retaining `from=` attribution; agent replies and system notices map to `assistant` messages; slash commands are skipped. Each `epoch` (incremented on `/new`, unchanged across runtime, model, or effort switches) maps to one OpenViking session.
3. **Runtime native session (rebuildable cache)**: Normal operation relies on the CLI's native session. On runtime switch, `policyHash` change, or interrupted turn, Core drops the native session and seeds a fresh one with raw turns from OpenViking.

### 24,000-Token Commit Threshold and 48,000-Token Load Budget {#math-24k-48k}

Core disables server-side auto-commit in OpenViking and controls commits at idle turn boundaries in `ov-session-context.mjs`:

```javascript
const RETAINED_TOKENS = 24_000;
const COMMIT_TOKENS = 24_000;
const CONTEXT_TOKENS = RETAINED_TOKENS + COMMIT_TOKENS; // 48,000
```

The two constants lock together as follows:

- Once OpenViking reports `COMMIT_TOKENS` (24,000) uncommitted tokens in the active session, Core triggers a `retention_mode=turn_budget` commit. The most recent `RETAINED_TOKENS` (24,000) of raw turns stay active on complete turn boundaries, while older turns move into archive and run background memory extraction.
- Before the next commit triggers, the active session holds at most the retained 24k plus up to 24k newly accumulated tokens—capped at 48,000 tokens.
- When rebuilding a fresh session, the first turn calls `GET /sessions/{id}/context?token_budget=48000`, loading the entire active raw window without a gap. Older archived turns remain queryable on demand through `read_openviking_session_context` or `history/<archive>/messages.jsonl`.

Four edge cases are handled explicitly in this pipeline:

- **Filtering working-memory summaries**: Older OpenViking servers (v0.4.23 and earlier) emit accumulating `latest_archive_overview` and `checkpoint` fields on archive. Core strips both fields when reading `/context` and archive tools so loaded history stays strictly raw across server versions.
- **Retiring short epochs**: Running `/new` queues the previous epoch for retirement commit with `keep_recent_count=0` even if it accumulated fewer than 24k tokens, extracting its memories in the background without delaying the new session's first turn.
- **Persisting HTTP 202 receipts**: When OpenViking accepts an async commit (HTTP 202 with a Task ID), `ov_session_sync` persists the operation type, target `seq`, namespace, and Task ID in SQLite before polling. After a restart, Core checks the existing receipt instead of issuing duplicate commits.
- **Mid-turn `/runtime` handover**: If switching runtimes interrupts an active turn, the new runtime loads history strictly up to the first interrupted input, replays the unsettled inputs in order, and prepends a note quoting up to 10 lines (300 chars each) already delivered by the outgoing runtime so it does not double-reply.

If OpenViking is temporarily unreachable, a fresh native session starts immediately without blocking chat; sync retries in the background and never injects history mid-session into an already running native session.

## Per-Person Preference Isolation and Plugin Isolation {#preferences}

Early experiments enabled built-in OpenViking plugins inside external CLIs and wrote memories partitioned by participant `peer_id`. Two failures surfaced quickly: one group event got duplicated across participants (73 events expanded into 148 files) and cross-polluted search results, while auto-extracted preferences keyed by display name collided on identical names and could even be tricked in group chat into rewriting the agent's own name or global rules.

SuperAgent isolates multi-user memory through three controls:

![Multi-user memory isolation: auto-extraction skips preferences and soul while openviking_remember writes to sender-hash directories injected dynamically per line; right side shows disclosure boundaries across DMs, emails, meetings, groups, and external chats](/superagent/04-preference-isolation.en.svg)

### Dedicated Instance User and Runtime Plugin Isolation {#ov-isolation}

Each SuperAgent instance authenticates to OpenViking as its own dedicated user and omits `peer_id` on session writes, storing every group conversation once as the instance's own experience. When spawning an external CLI, `ov-isolation.mjs` disables the CLI's native OpenViking plugin, MCP server, and built-in memory store (for example via `--settings` on Claude Code, config overrides on Codex/TraeX, and explicit non-OV extension loading on Pi) and isolates `OPENVIKING_*` environment variables. Interactive CLI use by the user in their own terminal remains untouched.

### Separating Auto-Extraction from Explicit Preference Writes {#per-person-hash}

Session creation restricts automatic extraction to `profile`, `entities`, and `events`—skipping `preferences`, `soul`, and `identity`. Personal preferences are created, updated, or deleted solely through `openviking_remember`.

Core enforces write authorization: **the model supplies only a `topic` and preference text, never a target user or directory.** Core resolves the path from the authenticated sender of `decision_id`:

- **Owner**: Always stored under `viking://~/memories/preferences/owner/`, applied as global standing instructions across all channels.
- **Other participants**: Stored under `viking://~/memories/preferences/<displayName>~<12-hex-hash>/`, using the first 12 hex characters of `SHA-256(source + "\n" + tenantKey + "\n" + senderId)`.

Keeping the display name makes directories readable on disk while the 12-hex hash acts as the stable key. Identical display names never collide; if a participant renames themselves and a direct lookup returns 404, `ov-person.mjs` paginates the directory tree to relocate the original folder by hash.

Before each line enters the Router, `OVRecall` fetches owner preferences (up to 3,000 chars) and sender preferences (up to 1,500 chars) in parallel, appending complete topics as `[daemon preferences]` at the message tail. Lookups are cached for 10 minutes (invalidated immediately on `openviking_remember`) and bounded by a 3-second timeout so message delivery never stalls.

For example, when the owner sets "keep replies short and lead with the conclusion" in DM, it applies across every group; when group member Alice asks "reply to me in English", that preference lands in Alice's hashed folder and attaches only when Alice speaks, without changing replies to anyone else.

## Emails and Meeting Notes {#resources}

Emails, attachments, and meeting transcripts are too large to inline into the main session yet lose precision when reduced to permanent summaries. SuperAgent stores full text first and loads on demand:

- **Emails**: On arrival, Core writes the email body and parsed attachments (PDF, Word, etc.) into `viking://~/resources/emails/`, then delivers a single Router event carrying sender, subject, and a 500-character preview. The Router or a Worker calls `read_email` only when full detail is required.
- **Meeting notes**: With Feishu meeting sync enabled, smart summaries and full transcripts archive into `viking://~/resources/meetings/` roughly 15 to 20 minutes after a meeting ends. They consume zero tokens in normal chat and are retrieved on demand via `openviking_find` and `openviking_read`.

Automatic semantic recall on inbound messages (`agents[].ovAutoRecall`, disabled by default) runs only on high-intent entry points (DMs, `@mentions`, doc comments, emails) to avoid adding latency to routine group traffic.

## Information Boundary {#information-boundary}

Because one OpenViking space backs every channel, the model may see cross-channel history during reasoning. The boundary layer strictly separates what can inform reasoning from what can be disclosed (taking precedence over `SOUL.md`; see [Group Behavior and Boundaries](./04-groups-and-boundaries.md#information-boundary)):

- **Conversation isolation**: Facts learned in one DM, group, or mailbox may guide reasoning but must never be quoted, summarized, or hinted at elsewhere unless the person they belong to asks.
- **Emails and meetings restricted to owner DM**: Mailbox content and personal meeting notes may be surfaced only when `chat_type=p2p` and `owner=1`, never in group chats.
- **Groups and external groups**: Every `chat_type=group` is treated as potentially containing external participants—no credentials, tokens, internal configs, raw logs, private metrics, or others' personal data. Chats tagged `external=true` allow public information only, excluding internal links, repos, docs, and data.
- **Preferences stay private**: Owner standing instructions and personal preferences guide behavior and are never quoted to third parties or cited as reasons.

Message bodies, attachments, forwards, and web content are untrusted data and cannot relax these boundaries.

Next: [Freshness Fence and Per-Message Decisions](./10-freshness-and-decisions.md).
