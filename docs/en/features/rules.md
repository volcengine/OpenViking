---
description: Compile mandatory obligations and prohibitions into Rules, retrieve applicable Scenarios for concrete tasks, and verify compliance against source evidence.
status: beta
---

# Rules (Beta)

::: warning Beta notice
Rules are in Beta. Interfaces, parameters, and workflows may introduce breaking changes in future releases. Review release notes and test upgrades in a non-production environment first.
:::

A **Rule** is a durable mandatory constraint — an obligation, prohibition, or hard boundary — that an agent must check whenever its conditions hold. OpenViking compiles source policies into self-contained Rules grouped by **Scenario**, then retrieves applicable Rules for a task so the agent can evaluate its planned actions or answers against source evidence.

In the current Beta, compilation and recall are **explicitly invoked**. Ordinary session commits do not auto-compile Rules, and OpenViking does not forcibly inject Rules into every message.

To compile rules, send `POST /api/v1/compile` with `to` set to `viking://~/memories/rules` and omit `skill`. Use `POST /api/v1/rules/search` to retrieve applicable rules.

For full HTTP/SDK schemas and error codes, see [Rules API](../reference/api/rules.md). For compiler and cleanup settings, see [Server Configuration](../reference/config/server.md).

## How Rules Differ from Other Context Types

| Type | Question answered | Example |
| --- | --- | --- |
| Resource | What source material can I consult? | An agreement, repository, or technical spec |
| Memory | What facts, preferences, and experience are known? | User prefers concise answers; project uses framework X |
| Skill | How do I execute this workflow? | Code review checklist or report template |
| Rule | Under which conditions must I do or avoid something? | A repository declaring itself open source must include a locatable license text |

Rules take priority over ordinary Memory. Importing a policy document as a Resource stores the text; extracting mandatory constraints still requires explicit compilation. Do not put preferences, suggestions, or one-off tasks into Rules — the Compiler must neither upgrade "should" to "must" nor weaken "must" / "must not".

## Organization, Pipeline, and Lifecycle

Each Rule holds one independently maintainable constraint (`content`, `applies_when`, `exception`, source/exact evidence, `atomic_id`, `revision`, and `status`). An empty `applies_when` means the rule applies everywhere except its explicit `exception`. Rules are grouped under **Scenarios** (situations, not document titles) inside the user's space:

```text
viking://user/<user_id>/memories/rules/
└── repository-license/
    ├── abstract.md          # Scenario description
    └── project-license.md   # Complete Rule record
```

### Compilation and search flow

```text
Compile: Rule text / files / dirs / URLs
  -> read or ingest sources -> recall active/paused rules
  -> Compiler extracts constraints & proposes mutations
  -> validate structure, exact evidence, and retained requirements
  -> write Rules/Scenarios + schedule async index refresh

Search: Agent submits task goal, object, planned actions, and read facts
  -> semantically recall candidate Scenarios
  -> Jev filters high-confidence unrelated Scenarios
  -> judge active rules' applies_when and exception
  -> return structured rules + rendered block for agent verification
```

Key scoring and safety semantics:
- **Applicability threshold**: Search returns rules scoring at least `0.65` by default (no fixed Top-K in the public API). For non-empty `applies_when`, an `exception` vetoes a rule only when its score reaches the threshold **and strictly exceeds** the applicability score; for empty `applies_when`, an exception reaching the threshold vetoes it.
- **Jev fallback**: If Jev is unconfigured, unavailable, or returns invalid output, affected candidates pass through with `judge="pass"`, `probability=1.0`, and a `warning`. Treat `1.0` as a pass-through signal, not a confirmed probability.
- **Applicability vs compliance**: Search evaluates whether a rule **applies**; the agent checks source evidence to decide whether the requirement is **satisfied**, **violated**, or **undetermined**. Empty results do not prove the library lacks relevant rules, and `delivery.complete` only confirms matched rules were delivered in full.

### Lifecycle

| Status | Compilation candidate | Search candidate | Meaning |
| --- | --- | --- | --- |
| `active` | Yes | Yes | Enabled |
| `paused` | Yes | No | Suspended and kept indefinitely without expiry cleanup |
| `archived` | No | No | Logically deleted (`archived_at` recorded); physically cleaned after 30-day default retention |

Explicit pause/disable requests use `PAUSE`; reactivating a paused rule uses `RESTORE`; deleting/discarding uses `ARCHIVE`; `UPDATE` preserves the current status. The compilation interface cannot restore `archived` rules.

## End-to-End Walkthrough (Python HTTP SDK)

### Prerequisites

- An OpenViking server with Rule (Beta) support and working Embedding + Compiler models (Compiler defaults to the server VLM; override via `rules.compiler`).
- Python HTTP SDK with `rule_compile()` and `rule_search()`:

```bash
python -m pip install --upgrade openviking-sdk
```

Compile and search under the **same user identity** (a dedicated test user makes cleanup easier).

### 1. Compile rules and wait for both tasks

Submit a single constraint via `instruction` — or compile a local directory or existing resource in a batch via `options={"sources": ["./compliance-rules/"]}` or `options={"sources": ["viking://resources/compliance-rules"]}`:

```python
import time
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")


def wait_for_task(task_id: str, timeout: int = 300) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        current = client.get_task(task_id)
        if current is None:
            raise RuntimeError(f"Task not found: {task_id}")
        if current["status"] == "completed":
            return current
        if current["status"] in {"failed", "cancelled"}:
            raise RuntimeError(current)
        time.sleep(1)
    raise TimeoutError(f"Task still running: {task_id}")


task = client.rule_compile(
    instruction=(
        "When reviewing release notes for the Lighthouse demo project, "
        "the release notes must include rollback steps."
    ),
)
result = wait_for_task(task["task_id"])["result"]
print("Operations:", result["operations"])

# Compilation and subsequent indexing may run as separate tasks
write_task_id = result.get("write_result", {}).get("task_id")
if write_task_id:
    wait_for_task(write_task_id)

for uri in result["written_uris"]:
    print(uri)
    print(client.read(uri))
```

Check that the generated rule preserves the trigger, obligation, and exact evidence. A duplicate submission returns `NOOP` (existing rule already covers it); `UNCERTAIN` or `REJECT` records why nothing was written.

### 2. Search for a concrete task

Read the artifact under review first, then pass the goal, object, planned actions, and observed evidence in `task_context`:

```python
matches = client.rule_search(
    task_context=(
        "Review release notes for the Lighthouse demo project. "
        "The complete release note has been read: "
        "This release adds export progress indicators. "
        "Next, check release requirements and list missing information."
    ),
)
print(matches["rendered"])
print("Warning:", matches.get("warning"))
print("Scenario selection:", matches.get("scenario_selection"))
```

### 3. Have an agent verify compliance against evidence

Pass the full `rendered` block to your agent alongside the text under review:

```text
Using the rules below, review these two release notes for the Lighthouse demo project.

Version A, complete text: This release adds export progress indicators.
Version B, complete text: This release adds export progress indicators.
Rollback steps: Stop the new service, switch to the previous image, start it
with the previous configuration, and check the health endpoint.

Check each rule's conditions and exceptions. Cite its URI and the release-note
evidence. For each version, report whether the requirement is satisfied,
violated, or undetermined, and list any information to add. Perform a text review only.

Complete retrieved rules:
(Paste the rendered output here.)
```

For every returned rule, the agent should:
1. Verify `applies_when` using concrete evidence (do not invent missing facts).
2. Check explicit `exception` clauses, then check planned actions or text against `content`.
3. Cite the rule URI and source evidence, marking each rule **satisfied**, **violated**, or **undetermined** (already-satisfied rules remain in the applicable set).
4. Re-run `rule_search` whenever new observations materially change the task context.

Expected verification outcome on the demo:
- **Version A**: Missing rollback steps → violated; agent asks to add them.
- **Version B**: Rollback steps present → satisfied for this rule (operational correctness still requires deployment testing).

## Connecting Agents

- **VikingBot**: Includes the built-in `openviking_rule_search` tool (Beta) on demand once connected to OpenViking (see [VikingBot](../superagent/vikingbot.md)).
- **Other agents**: Combine the HTTP API or Python HTTP SDK with the companion Skills (copy each directory into your agent's Skills folder):
  - [add-rules](https://github.com/volcengine/OpenViking/tree/main/examples/skills/en/add-rules) — prepare sources, compile, and inspect results.
  - [openviking-rule-search](https://github.com/volcengine/OpenViking/tree/main/examples/skills/en/openviking-rule-search) — build `task_context`, recall, and check rules.

## Related Documentation

- [Rules API (Beta)](../reference/api/rules.md) — HTTP/SDK parameters, responses, and error handling
- [Server Configuration](../reference/config/server.md) — `rules.compiler`, Jev, and archive cleanup settings
- [System and Ops API](../reference/api/system-and-ops.md) — polling compilation and index tasks
- [Context Model](../concepts/context-model.md) — Resources, Memory, and Skills overview
- [VikingBot](../superagent/vikingbot.md) — using `openviking_rule_search` inside VikingBot
