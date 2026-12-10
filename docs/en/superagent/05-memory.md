---
description: What OpenViking SuperAgent stores in OpenViking, how it keeps preferences per person, how it carries on across sessions and runtimes, and its role file SOUL.md.
---

# Memory

All of SuperAgent's memory lives in OpenViking, and SuperAgent alone reads and writes it. The runtimes it starts (Claude Code, Codex and the others) do not load their own OpenViking plugins: a plugin cannot tell who wrote a line, and it would recall and capture on its own, duplicating SuperAgent's work.

## What is stored {#what-is-stored}

Each instance has its own user identity in OpenViking, and everything below is stored under it:

| Content | Where it comes from | Location |
| --- | --- | --- |
| Conversations | The daemon syncs every direct chat, group and document comment into an OpenViking session, naming each speaker (`from=`). Group lines that did not wake it are synced too | The instance's sessions |
| People, entities, events | Extracted by OpenViking from the conversation, each event once | The instance's memories |
| Personal preferences | Written with `openviking_remember` when someone says how they want to be treated | `memories/preferences/owner/` (owner), `memories/preferences/<name>~<id>/` (anyone else) |
| Email | Stored before the agent sees it, with attachments parsed to text | `viking://~/resources/emails/` |
| Meeting notes | When enabled, smart notes and transcripts of your Feishu meetings | `viking://~/resources/meetings/` |
| Timer state | Timers and the check record of each occurrence | `viking://~/resources/superagent/<instance-id>/timers-state.json` |
| Material someone asked it to keep | A link or file someone asked it to save, imported into OpenViking | `viking://~/resources/inbox` by default |

Email and meeting notes are covered in [Timers, meeting notes and email](./06-timers-meetings-email.md).

## Per-person preferences {#preferences}

Preferences are kept per person and found by a key, never by a display name. The owner has one `owner` directory on every channel; anyone else gets a `<name>~<id>` directory, where the id is a hash of their channel identity, so namesakes stay apart and a renamed person keeps theirs.

A preference belongs to whoever said it: the daemon decides from the message's real sender, and the model supplies only the topic and the words. If someone in a group says "reply to me in English from now on", that applies to them only; if the owner says "keep the weekly report to five points" in a direct chat, it becomes a standing rule everywhere.

Before passing a line to the model, it attaches the owner's preferences and the sender's (waiting at most 3 seconds; on a timeout it goes on without them). Someone's preferences apply only to them and are never passed on to a third person.

OpenViking extraction writes no preferences and never changes the agent's own name or role. If someone asks it to behave differently for everyone, or to treat another person differently, it asks the owner first.

## How it uses memory {#how-it-uses-memory}

For a substantive question it first looks in OpenViking: has this been answered before, was something decided, is something still open. Core gives every runtime the same tools:

| Tool | Purpose |
| --- | --- |
| `openviking_find`, `openviking_search` | Semantic and keyword retrieval |
| `openviking_read`, `openviking_list` | Read and browse `viking://` paths |
| `openviking_add_resource` | Import a link or workspace file someone asked it to keep |
| `openviking_remember` | Store, change or remove a person's preference |
| `read_openviking_session_context` | Read older conversation archives |

To run one semantic search automatically on each line, set `agents[].ovAutoRecall` to `true` in `config.json` (default `false`). It searches only where it is likely to answer: direct chats, group lines that @mention it, document comments, and events such as email.

## New sessions, runtime switches and restarts {#session-continuity}

A runtime's own session keeps its native context and compaction. When a new session starts (`/new`, a runtime switch, or a session that cannot be resumed), the first real input carries OpenViking's recent raw conversation, and it reads older history with `read_openviking_session_context` when it needs to. Switch from Codex to Claude Code and the new session still knows what was being discussed.

## The role: SOUL.md {#soul}

The role (the Soul) is an ordinary Markdown file, by default at `viking://~/SOUL.md` under the instance's OpenViking user; `agents[].soulUri` can point at another `viking://` address or a local file. It has two parts:

- **Identity and purpose**: who it is, whom it works for, what it is responsible for, how much it joins in group conversations, and its voice.
- **Default behavior**: how it acknowledges, whether it reports progress, how it presents finished work, its habits in direct chats and groups.

Setup seeds one from a bundled template with one of two roles: colleague (`colleague`, an AI coworker in work groups) or Q&A (`qa`, verified product answers within privacy and topic boundaries). It asks before replacing a Soul that has text, and upgrades never change an existing one.

Edit the Soul in OpenViking directly, or ask it to in your direct chat, then restart or send `/new`. Knowledge about the owner or the product belongs in OpenViking memory, not in the Soul. The Soul can narrow its permissions and what it discloses, never widen the system boundaries; see [Information boundary](./04-groups-and-boundaries.md#information-boundary).

> **Note**: early releases kept the Soul at `viking://~/memories/soul.md`. It is still read when the root `SOUL.md` is missing or empty; this fallback will be removed no later than March 31, 2027. Move its contents to `viking://~/SOUL.md` before then.

## Several instances {#multiple-instances}

Each instance needs its own OpenViking configuration (`ovConfig`), and setup creates a separate user identity for each new one, so instances do not share memory by default. A service you connect to with an API key identifies the user by the key: if another instance already uses that key, setup asks you to choose shared memory explicitly or use another key.

Run a given instance under a given OpenViking user on one machine only. To move it, stop the old one first.

## When OpenViking is unavailable {#when-openviking-is-down}

Messages keep flowing. New sessions start without history for the moment, and syncing retries in the background; a session already running is not suddenly fed recovered history. Timer operations report that they are unavailable and never overwrite OpenViking's state with an empty one. If OpenViking rejects the configuration or credentials at startup (a 4xx), the daemon does not start.

The **Memory** page of the local console shows how much of the conversation is synced, the email and meeting notes stored, where the Soul is read from, and the preferences and search results attached to each recent line.
