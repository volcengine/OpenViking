---
description: "How OpenViking SuperAgent stores and uses memory: the per-instance OpenViking layout, per-person preference isolation, unified memory tools, session and runtime continuity, SOUL.md, and multi-instance isolation."
---

# Memory

All of SuperAgent's long-term memory lives in OpenViking and is read and written exclusively by Core. When launching external runtimes (Claude Code, Codex, Pi, etc.), Core disables each CLI's built-in OpenViking plugin—native plugins cannot tell who spoke each line in a group chat and would recall and capture separately, duplicating memory.

## What is stored {#what-is-stored}

Each SuperAgent instance owns a dedicated user identity in OpenViking, organizing all data under `viking://~/`:

![Per-instance OpenViking memory layout and tools: left shows the viking://~/ layout for sessions, auto-extracted entities/events, per-person preferences, emails, meetings, inbox, timers, and SOUL.md; right shows the five unified Core memory tool groups exposed to all runtimes](/superagent/18-openviking-memory-layout.en.svg)

| Content | Source and Write Path | Location |
| --- | --- | --- |
| **Conversations** | Daemon syncs all direct chats, groups, and document comments into OpenViking sessions with `from=` speaker tags; unwoken `held` group lines sync too | Instance sessions |
| **People, entities, events** | Extracted automatically by OpenViking from conversations, storing each event once | Instance `memories/` |
| **Personal preferences** | Saved explicitly via `openviking_remember` when someone states how they prefer to be answered | `memories/preferences/owner/` (owner), `memories/preferences/<name>~<id>/` (everyone else) |
| **Emails** | Archived in full before the agent sees them, with PDF, Word, Excel, and PowerPoint attachments parsed to searchable text | `viking://~/resources/emails/` |
| **Meeting notes** | Smart notes and transcripts of Feishu meetings you attend once sync is enabled | `viking://~/resources/meetings/` |
| **Timer state** | Timer definitions and execution check logs | `viking://~/resources/superagent/<instance-id>/timers-state.json` |
| **Saved materials** | Links or workspace files someone asked it to store | `viking://~/resources/inbox` by default |

See [Timers, meeting notes and email](./timers-meetings-email.md) for scheduled triggers, meeting sync, and email workflows.

## Per-person preferences {#preferences}

Preferences are keyed by channel identity hash rather than display name. The owner shares a single `owner/` directory across every channel; everyone else gets `<name>~<id>/` where `id` is derived from a hash of their channel identity—so two people sharing a display name never collide and renaming preserves history.

Core assigns the destination path from the message's authenticated sender while the model supplies only the topic and preference text. If Alice says "reply to me in English" in a group, it applies to Alice alone; when the owner says "keep weekly reports under five bullets" in DM, it becomes a standing rule everywhere.

Before passing a line to the model, Core attaches owner preferences and sender preferences (bounded by a 3-second timeout so messaging never stalls). Others' preferences apply solely to them and are never quoted to third parties.

Automatic OpenViking extraction never writes preferences and never edits the agent's name or role. If someone asks it to change behavior for everyone or treat another teammate differently, it checks with the owner first.

## How it uses memory {#how-it-uses-memory}

On substantive questions, the agent checks OpenViking first to see whether a question was already answered, a decision was recorded, or work remains open. Core exposes the same memory tools to every runtime:

| Tool | Purpose |
| --- | --- |
| `openviking_find`, `openviking_search` | Semantic and keyword retrieval |
| `openviking_read`, `openviking_list` | Read full content or browse `viking://` paths |
| `openviking_add_resource` | Import links or workspace files into OpenViking |
| `openviking_remember` | Store, update, or remove the speaker's preference |
| `read_openviking_session_context` | Paginate older archived conversation transcripts |

To run one automatic semantic lookup on inbound messages, set `agents[].ovAutoRecall` to `true` in `config.json` (default `false`). It runs only on high-intent entry points (DMs, `@mentions`, document comments, emails) to avoid adding latency to routine group chatter.

## New sessions, runtime switches and restarts {#session-continuity}

During normal operation, each CLI keeps its native session and compaction. When a fresh session starts (`/new`, switching engines via `/runtime`, or rebuilding an interrupted session), the first input loads recent raw conversation directly from OpenViking, and older archives remain readable via `read_openviking_session_context`. Switching from Codex to Claude Code picks up mid-conversation without losing context.

![Memory and context pipeline: multi-channel events enter the single global Router session and cognition_journal, mirror per epoch to OpenViking, trigger turn_budget commit at 24k uncommitted tokens retaining 24k active raw turns, and load up to 48k raw tokens on runtime switch or session rebuild](/superagent/03-memory-pipeline.en.svg)

For the 24k rolling commit / 48k load budget and isolation internals, see [Memory and Context Continuity](./memory-continuity.md).

## The role: SOUL.md {#soul}

The role file (Soul) is a plain Markdown document stored by default at `viking://~/SOUL.md` under the instance's OpenViking user (or pointed elsewhere via `agents[].soulUri`). It has two sections:

- **Identity and purpose**: Who the agent is, whom it works for, what it owns, how actively it participates in groups, and its tone.
- **Default behavior**: How it acknowledges requests, reports progress, presents finished work, and behaves in DMs versus groups.

There are two built-in templates: **colleague** (`colleague`, an AI teammate in work groups) and **Q&A** (`qa`, answering product questions while keeping strict privacy and topic boundaries). `ovsa setup` does not ask for a new instance's role: it keeps the one your OpenViking has already, and where there is none the answer about Feishu access decides: the colleague if it may act as you, the Q&A assistant if it may not. Other channels get the colleague. Upgrades never touch your `SOUL.md`.

Edit `SOUL.md` directly in OpenViking or ask the agent to update it in owner DM, then restart or send `/new` to apply. Keep factual knowledge about the owner or product in OpenViking memory rather than stuffing it into `SOUL.md`. `SOUL.md` can narrow permissions and disclosure scope, never relax system boundaries (see [Information boundary](./groups-and-boundaries.md#information-boundary) and [Prompt Layering and Prefix Caching](./prompts-and-cache.md)).

> **Note**: Earlier releases stored the Soul at `viking://~/memories/soul.md`. It is still read as a fallback when root `SOUL.md` is missing or empty; this compatibility ends no later than March 31, 2027. Move your contents to `viking://~/SOUL.md` before then.

## Several instances {#multiple-instances}

Each instance requires its own OpenViking configuration (`ovConfig`). With an API key, the instance is whichever user the key belongs to, so opening OpenViking with the same key shows you its memory. Two instances on one key share one memory, which `ovsa setup` points out. Their timers stay apart. They share `viking://~/SOUL.md` too. To give one instance a role of its own, copy the file to another address such as `viking://~/SOUL-<instance id>.md`, set that instance's `soulUri` to it in `~/.ov-superagent/config.json`, and run `ovsa restart <instance id>`; the agent can guide you through it. To keep memories apart, give them keys of different users, or, with an administrator's key, let `ovsa setup` create a user for the instance. On a server without authentication or in Trusted mode, each instance gets a user of its own.

Run a given instance under a given OpenViking user on only one machine at a time; stop the old host before migrating.

## When OpenViking is unavailable {#when-openviking-is-down}

Chat messaging continues if OpenViking is temporarily unreachable: new sessions start without history, background sync retries until recovery, and already-running native sessions are never interrupted with late history injections. Timer operations report unavailable rather than overwriting stored state with empty data. If OpenViking rejects configuration or credentials at startup (4xx), the daemon exits immediately.

The **Memory** page in the local console (`http://127.0.0.1:3737`) shows sync progress, archived emails and meeting notes, the active `SOUL.md` path, and the preferences and search hits attached to each recent message.
