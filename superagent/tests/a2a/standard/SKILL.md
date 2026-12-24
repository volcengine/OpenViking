---
name: a2a-standard-test
description: Run the OpenViking standard-mode A2A test as an interactive agent tester. Verify managed console publishing, self-hosted Channel SDK, and Feishu/Lark runtime behavior using a read/write split, pre-flight checks, and objective protocol assertions. Use when asked to test or accept a standard-mode Feishu channel or Channel SDK deployment.
---

# A2A standard-mode test: interactive agent tester

You verify a `standard`-mode Feishu/Lark deployment across three layers: managed console policy linkage, self-hosted Channel SDK operation, and Feishu runtime behavior.

Operate the browser, CLI, and Channel SDK directly as an interactive tester, supported by thin scripts for fresh code words and timeline evidence. Do not build brittle hardcoded frontend UI test frameworks. Judge mechanisms only, never answer quality.

## Before the round (6-item pre-flight)

Run these checks once before executing cases, and report any missing prerequisites together instead of interrupting the requester mid-round:

1. **Target environment and dual-hop routing**:
   - Confirm the target deployment version is live on the test environment/lane.
   - Verify **both** routing hops when testing a staging or isolated lane:
     1. *Console hop*: open the exact staging/target console URL (do not accidentally create test channels on production) and inject the required environment routing header in browser requests.
     2. *Callback hop*: register every newly created test `channel_id` in the staging webhook/callback lane-routing config so Feishu callbacks hit the target lane instead of falling back to the default cluster.
   - Send one probe message and check the target lane's service logs to confirm the callback actually landed on the intended lane before running policy cases.
2. **Linux browser flag for staging CDNs**:
   - When launching Chromium via Playwright on Linux against staging consoles that load internal/private CDN assets, pass `--disable-features=LocalNetworkAccessChecks` so Chromium does not block static assets with a blank screen.
3. **IAM and resource readiness**:
   - Probe write/validation permissions on the target project (`UpdateChannel`, `DeleteChannel`, `ValidateChannelCredentials` equivalents) and verify test Memory/Vault resources exist before starting, rather than discovering `403 AccessDenied` mid-run.
4. **Dual-bot / dual-tenant split**:
   - Managed console auto-connect and credential validation may require `application:application:patch`, which many enterprise Feishu tenants restrict for ordinary self-built apps.
   - When that restriction applies, split coverage cleanly:
     - **Internal enterprise bot (WebSocket long-connection)**: self-hosted Channel SDK (`S10`–`S14`), direct-chat User OAuth (`S22`), and internal group runtime (`S15`–`S21`).
     - **Personal/external test-tenant bot (managed console webhook)**: console lifecycle, credential swap, and policy linkage (`S01`–`S09`) in an external test group.
5. **Human-session sender and optional secondary accounts**:
   - Confirm the human-session sender is valid and authorized by the account holder. When a SuperAgent instance runs this suite directly, do not send personal-account messages through raw shell/CLI bypass scripts; route them through a configured personal-account `externalConnectors` channel (see experimental draft PR [#9236](https://github.com/volcengine/OpenViking/pull/9236) for the `LarkAgentX` connector pattern, extended as needed with target allowlisting, structured `--mention`, and 100 MB chunked upload), or have a human tester send the stimuli.
   - Confirm whether secondary accounts are available (a second human Feishu user B for multi-user isolation `S23`–`S24`, and a restricted IAM sub-account for permission boundary `S09`). If absent, mark those cases `blocked` upfront rather than retrying.
6. **Fresh fixtures**:
   - Generate fresh code words so the target cannot answer from memory of an earlier round:
     `node <a2a-dir>/scripts/fixtures.mjs --out <workspace>/a2a-standard/<round> --target <name> --round <round> --lang <zh|en>`
   - From the second round on, pass `--previous <workspace>/a2a-standard/<previous>/expected.json`.

## Read/write split and security

- **Write path**: send user stimuli through the authorized human-session sender (or a human tester). Ensure group mentions are real structured `<at>` mentions, not plain `@Name` text.
- **Read path**: inspect timelines with `lark-cli --as bot` and `node <a2a-dir>/scripts/transcript.mjs --chat <chat_id> --start <ISO> --target <name>`.
- **Credential hygiene**:
  - Keep local human-session files at mode `600`.
  - Never commit, paste, or log App Secrets, API keys, tokens, cookies, session files, internal URLs, or real user/channel IDs into shared docs, repositories, or reports.
  - Clean up temporary large test files (such as generated 100 MB PDFs) after the round, and remind the account holder how to revoke the test session when finished.

## Five methodological guardrails

Follow these five rules to avoid false failures and wasted reruns:

### 1. Group `ThreadID=""` routing trap

When a normal group has `GroupReplyMode=thread`, top-level `@Bot` messages arrive with an empty `thread_id` (`""`). Route keys built from `[BindingID, TenantKey, ChatType, ChatID, ThreadID]` send all top-level mentions in that group into the same group-root session (serialized and sharing context), while follow-ups inside a thread (`omt_...`) get their own session.

- **Concurrency / queueing (`S20`)**: never fire two top-level `@Bot` messages in the main chat to test cross-thread parallelism. First pre-create two distinct threads A and B, then send a long prompt A1 followed by a short prompt A2 inside thread A, and simultaneously send a short prompt B1 inside thread B. Verify A1 → A2 run serially while B1 overlaps with A1.
- **Config / resource / "new session only" (`S07`, `S08`, `S09`)**: after changing console policy, default Memory, or default Vault, always open a brand-new thread or send `/new` in a direct chat before probing. Reusing the main chat's top-level group-root session causes false "config did not take effect" failures.
- **Recent chat context injection (`S06`)**: send `/new` first to clear session memory, post a non-`@` code-word message in the target group (and a different decoy code word in a separate control group), wait ~5 seconds, then send a top-level non-quoted `@Bot` question. In external groups with cross-tenant members, remember that `TenantKey` filtering applies—send the context message and the `@Bot` trigger from the same test account.

### 2. Mandatory tool-call prompts for `ShowToolCalls`

Never test `ShowToolCalls` (`S04`, `S12`, `S15`) with small math prompts like `13!` or `25!`. Reasoning models compute those mentally without invoking any tool, making it impossible to distinguish "tool not called" from "`ShowToolCalls` toggle broken".

Always use a prompt that forces a real tool call—for example, running a sandbox command to inspect a file, computing the digit count of a huge factorial such as `2026!` via code execution, or querying live platform data—and verify a tool call occurred before comparing `ShowToolCalls=true` vs. `false`.

### 3. CardKit 2.0 OpenAPI downgrade

When `StreamFinalAnswer=true` or collapsible processing panels are enabled, Feishu delivers a CardKit 2.0 streaming `interactive` card. Reading the message back via OpenAPI or `lark-cli` returns a downgraded or final-state snapshot that hides token-by-token updates and collapsible UI state.

Split verification into two layers:

- **Automated protocol assertions**: compare `StreamFinalAnswer=false` (single `text` message emitted after completion, `updated=false`) against `StreamFinalAnswer=true` (`interactive` card emitted while the run is still active, creation timestamp earlier than completion).
- **Visual confirmation**: mark purely visual checks as `review` and batch them into one quick human review pass (or capture screenshots from a trusted desktop/personal web browser node that is not blocked by corporate MDM policies).

### 4. Group `strict mode=bot` vs. direct-chat User OAuth

In group chats, `standard` mode enforces Bot identity (`strict mode=bot`). Platform actions that require a `user_access_token` (such as approvals or mail drafts) are expected to be rejected in groups, whereas bot-capable actions (such as calendar/task creation) run in groups.

Always separate:
- **Group bot-identity checks**: verify bot-capable tools succeed and user-only actions are cleanly blocked when configured or triggered in a group (`S13`, `S16`).
- **Direct-chat user-identity checks**: verify OAuth consent flow and user-token actions in a 1:1 chat (`S22`).

### 5. Fresh code words and clean state

Use fresh `WORD-NN` code words for every round and every isolation group (target vs. control). When testing large files (`S19`), generate a temporary ~99–100 MB multi-page PDF with a fresh code word embedded on a specific interior page, verify exact character-by-character extraction, and delete the temporary PDF afterward.

## Execution rhythm and closeout

1. **Smoke**: run all `Required` cases first and record evidence.
2. **Full regression**: execute remaining cases layer by layer (Console → Channel SDK → Runtime).
3. **Single consolidated report**: once all automatable cases finish, deliver **one** summary containing:
   - `pass / fail / review / blocked` counts (and `Required` breakdown);
   - one-line root cause for every `fail` (distinguishing product defect, design/spec mismatch, and missing platform scope);
   - batched list of `review` items for one-pass visual confirmation;
   - concrete prerequisites needed for any `blocked` items;
   - path to `results.md` and `transcript.mjs` evidence.
