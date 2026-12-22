# Conflicting claims

A conflict is a material disagreement: two claims that cannot both hold for the same subject under the same conditions. Compare the sources you read with each other and, when the target has pages, with the statements of the existing pages. Record every conflict. Present every side. Never choose a side and never drop the claim that lost.

## What to compare

Start from the statements that limit something: that an action is not possible or not supported, that a rule holds only under a condition, that a value has a limit. For each, look through the other sources for a statement about the same subject that says the opposite. Compare claims of any form, not only wording such as "not supported":

- Capabilities and limits: one source says an action is unsupported, another gives steps for it.
- Values, dates and defaults: different numbers, limits, windows or thresholds for one subject.
- States, rules and workflows: mutually exclusive rules, such as required and optional.
- Ownership: different teams or components named as responsible for one thing.
- Existing conclusions: a source that contradicts a statement of an existing page.

## Decide whether claims conflict

Align both claims on `subject`, `attribute` and `scope`. The scope is the version, platform, plan or period that the statement's own wording names. Record a conflict only when the first two answers are Yes and the last three are No.

| Question | Yes when |
| --- | --- |
| Same subject? | Both name the same subject and the same property of it. |
| Incompatible? | Both cannot hold at once. Complementary facts, a rule with an exception it states itself, opinions that coexist, and one claim in different words are compatible. |
| Disjoint scopes? | Each names a version, platform, plan or period that the other does not cover. |
| Replaced or withdrawn? | A source states that it replaces the other for this claim, or the content is marked as a draft or as withdrawn. |
| Settled or incidental? | A discussion gives a final decision, or the difference comes from an example, a hypothesis, an external practice or a personal preference. |

A statement that names no scope covers every scope. Judge scope from the wording of each statement alone: a version, date or plan that neither statement names does not separate them, and which source looks newer does not matter here. An unqualified "X is not available" conflicts with a guide that documents X. A request or FAQ that says a capability is unsupported is such a statement. Record its conflict with a guide that documents the capability, and leave to the reviewer which statement is current.

## Put a conflict on a page

Write one complete sentence in the body of the page that carries the claim. The sentence presents every side with its citation and says that the sources do not settle it. Then add one record to the trailing comment of that page:

```markdown
<!-- CONFLICTS_CONTENT
{
  "match_text": "The sentence from the body, copied exactly.",
  "problem_description": "What differs, in one sentence.",
  "reason": "Where each claim is (source and section), and why the scopes collide. Name the evidence that would settle it.",
  "severity": "medium",
  "state": "unfixed",
  "begin_time": 1792500000,
  "fix_plan": "",
  "fix_time": null,
  "resolution_basis": "",
  "conflict_type": "fact",
  "resolved_by": ""
}
-->
```

- `match_text` is copied exactly from the body. Frontmatter and comments are not part of the body.
- `severity` is the worst plausible consequence of acting on the wrong claim: `high` for external commitments, safety, permissions, privacy, compliance, money, or blocked work of other people; `medium` for recoverable internal cost such as rework or inconsistent practice; `low` when only understanding is affected.
- `conflict_type` is `human_conclusion` when a source contradicts a sentence that a person settled, `opinion` when sources propose different answers to an open decision, and otherwise `fact`.
- `state` stays `unfixed`, and `fix_plan`, `fix_time`, `resolution_basis` and `resolved_by` stay empty. Compile presents disagreements and leaves the decision to reviewers.
- `begin_time` is the current time in Unix seconds. Take it from `runtime.time_unix` of the assignment or from `time_unix` of the task; when the task gives neither, read the clock once, for example with `date +%s`.

End every new or updated page with exactly one `CONFLICTS_CONTENT` comment. Its content is the page's records as comma-separated JSON objects, with no array around them. A page without records carries the empty comment:

```markdown
<!-- CONFLICTS_CONTENT
-->
```

A record whose `fix_plan` is exactly `用户手动解决内容冲突，修正后的内容如正文所示` is a human resolution: keep that sentence and that record as they are, and record a contradicting source as a separate `human_conclusion` record.

Severity sets the order of review. It never decides whether a conflict is recorded.
