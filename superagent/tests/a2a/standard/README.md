# A2A standard-mode test

[A2A overview](../README.md) · [Cases](cases.md) · [Tester instructions](SKILL.md)

The A2A standard-mode test checks a Feishu/Lark deployment running in `standard` mode across its three layers: managed console publishing and policy linkage, self-hosted Channel SDK operation, and Feishu runtime behavior.

The core A2A suite in [`../README.md`](../README.md) drives a target bot from another bot. A `standard`-mode deployment drops `sender_type=app` (bot) messages by design and requires real human-sender mentions (`Trigger=mention`) in groups. This suite adapts the A2A methodology for that boundary: an AI agent acts directly as the interactive tester—operating the browser, CLI, and Channel SDK—paired with thin read-only scripts for fresh code words and timeline evidence, rather than maintaining brittle hardcoded UI automation.

This page is for the person who asks for a round and reads its result. The tester follows [`SKILL.md`](SKILL.md) and [`cases.md`](cases.md).

## What it checks

Like the core A2A suite, this test judges mechanisms rather than answer quality:

- **Managed console and policy linkage (`S01`–`S09`)**: channel creation, credential validation, webhook/callback routing, group trigger and reply mode switches, streaming and tool-call display toggles, recent-context injection, default Memory/Vault mounting, and config-change session isolation ("new sessions only").
- **Channel SDK self-hosted (`S10`–`S14`)**: WebSocket long-connection startup, multi-app concurrency, explicit streaming/display overrides, group `user`-identity interception (`strict mode=bot`), and default resource mounting on fresh sessions.
- **Feishu runtime (`S15`–`S24`)**: streaming cards and tool-call panels, rich-text/native cards, document/file links, media and 100 MB large-file attachments, thread queueing vs. cross-thread parallelism, direct-chat `/new` reset and User OAuth consent, and multi-user/multi-tenant isolation.

## Read/write split

Enterprise Feishu/Lark tenants typically disallow `im:message.send_as_user` on self-built apps, while `standard` mode filters bot messages. This suite separates sending from evidence collection:

| Path | Mechanism | Purpose |
|---|---|---|
| Write (stimuli) | Authorized human-session sender (a personal-account `externalConnectors` adapter—see experimental draft PR [#9236](https://github.com/volcengine/OpenViking/pull/9236)—or a human tester) | Sends real user messages, structured `@Bot` mentions, quotes, thread replies, and large files |
| Read (evidence) | `lark-cli --as bot` + [`../scripts/transcript.mjs`](../scripts/transcript.mjs) | Pulls read-only group/thread timelines with millisecond timestamps, `msg_type`, `thread_id`, and `updated` flags |

When a SuperAgent instance runs this suite itself, avoid driving `cv-cat/LarkAgentX` directly from shell scripts—that bypasses SuperAgent's unified delivery layer, target allowlist, and send auditing. Instead, mount a personal-account connector through `externalConnectors` following the pattern in experimental draft PR [#9236](https://github.com/volcengine/OpenViking/pull/9236). Because `#9236` is an experimental draft limited to plain-text replies, full standard-mode coverage (proactive sends, structured `@` mentions, and 100 MB chunked uploads) requires extending that connector with target allowlisting, structured mentions, and attachment support—or pairing with a human tester for the write path.

## What is here

| File | Purpose |
|---|---|
| [`SKILL.md`](SKILL.md) | Tester instructions written as a skill: pre-flight checklist, read/write split, dual-bot tenant split, five methodological guardrails, and reporting rules. |
| [`cases.md`](cases.md) | The 24 mechanism cases (`S01`–`S24`), grouped by layer, with automation tier, stimulus, pass criterion, timeout, and results table. |
| [`../scripts/fixtures.mjs`](../scripts/fixtures.mjs) | Shared generator for fresh `WORD-NN` code words (`--previous` prevents reuse across rounds). |
| [`../scripts/transcript.mjs`](../scripts/transcript.mjs) | Shared read-only timeline collector; recognizes both `[C..]` and `[S..]` case tags. |

## Running a round

1. Run the six-item pre-flight check in [`SKILL.md`](SKILL.md) before sending the first stimulus (target environment/lane routing, IAM permissions, test resources, bot credentials/tenants, human-session sender, and optional secondary accounts).
2. Generate fresh code words with `node ../scripts/fixtures.mjs --out <workspace>/a2a-standard/<round> --target <name> --round <round> --lang <zh|en>`.
3. Execute in three stages:
   - **Smoke**: run `Required` cases first.
   - **Full regression**: console (`S01`–`S09`) → SDK self-hosted (`S10`–`S14`) → runtime (`S15`–`S24`).
   - **Single consolidated closeout**: deliver one summary with `pass / fail / review / blocked` counts, protocol evidence from `transcript.mjs`, and a batched list of visual-review items.

## Reading the result

Each case is recorded as `pass`, `fail`, `review`, `blocked`, or `not-run`:

- `pass`: objective protocol and behavior checks passed.
- `fail`: product defect, missing expected behavior, or missing required platform permission (name the missing scope in `Note`).
- `review`: protocol-level checks passed automatically, but client-side visual rendering (such as CardKit 2.0 streaming polish or collapsible tool panels) awaits a quick human look or desktop browser screenshot.
- `blocked`: missing external prerequisite (for example, a second human test account or a restricted IAM sub-account).

## Limits

- Feishu/Lark only.
- OpenAPI message listing downgrades CardKit 2.0 streaming `interactive` cards to static final snapshots; automated checks validate protocol signals (`msg_type`, timestamps, `updated` flag), while visual polish is batched into `review` or verified from a desktop/personal web client.
- Headless Linux hosts without corporate device-trust (MDM) certificates cannot open enterprise Feishu web or the enterprise open platform directly; pair headless Linux execution with either a batched human review pass or a trusted desktop/personal-tenant browser node.
- Local human-session files must be kept at permission `600`, never committed or logged, and revoked after testing.
