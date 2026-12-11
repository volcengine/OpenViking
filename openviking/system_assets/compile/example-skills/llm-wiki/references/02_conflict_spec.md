# Conflict spec: how to identify, judge, and record conflicts

A conflict is a material disagreement between claims: two claims that cannot both hold for the
same subject under the same conditions. Claims may sit in two different sources (inside your
shard or in a cross-shard related source), inside one source (a summary and its own table, an
overview and its own steps), or between a new source and a human-protected conclusion in the
existing Wiki. Record every conflict you find. Never silently choose a side, and never drop the
claim that lost.

## 1. What to compare while reading

Do not look only for "cannot / not supported" phrasing. Compare claims of any form across your
sources and within each source:

- **Capabilities & limits**: one source says an action is unsupported/disallowed while another gives steps or states it is available.
- **Values, dates, & defaults**: different numbers, limits, retention windows, release dates, default settings, or thresholds for the same subject.
- **States, rules, & workflows**: mutually exclusive affirmative rules (e.g., synchronous vs asynchronous, automatic vs manual, required vs optional, different approval paths).
- **Ownership & responsibilities**: different teams, roles, or components named as the owner of the same responsibility.
- **Human-protected baseline conclusions**: any source claim (affirmative or negative) that contradicts a human-settled sentence listed on your task sheet.

## 2. Alignment and five-question test (before recording)

Before recording any disagreement, verify both sides with their surrounding paragraphs. Align
both claims on three short phrases each:

- `claim_a`: `subject`, `attribute`, `scope`
- `claim_b`: `subject`, `attribute`, `scope`

The subject is the product, component, or object a statement talks about. The attribute is the
property, rule, value, or capability it asserts. The scope is the version, platform, plan,
period, or population that the statement's own wording names, or `none` when it names none.

Record a conflict **only** when the first two answers are **Yes** and the last three are **No**:

| Question | Ask | Yes when |
| --- | --- | --- |
| `same_subject` | Do the two name the same subject and the same attribute? | the same product, component, object, or rule, and the same property, value, or capability of it |
| `incompatible` | Can both claims hold at the same time? | values, dates, states, responsibilities, or requirements that exclude each other. Complementary facts, a general rule together with an exception it states itself, opinions that coexist, and one claim phrased in different words or units are **not** incompatible |
| `disjoint_scope` | Do the two apply to scopes that exclude each other? | each names a version, platform, plan, period, or population that the other does not cover |
| `replaced_or_withdrawn` | Does one source explicitly replace the other for this claim, or is the conflicting content explicitly withdrawn or marked as a draft? | nothing is left to resolve |
| `settled_or_incidental` | Does a discussion provide an applicable final decision, or does the difference come from an example, a hypothesis, an external practice, or a personal preference rather than a claim about the subject? | the difference is not a claim about the subject |

Judge scope from each statement's own wording. A statement whose scope is `none` covers every
scope the other names, so the two are not disjoint: an unqualified "X is not available" also
excludes "X is available under condition Y". Attribution alone does not remove a contradiction
between requirements for the same subject.

**Never explain away a contradiction by inventing unstated qualifiers or timelines.** If one source
(such as a feature request or FAQ) states that a capability is unsupported without naming a date,
version, or deprecation notice, and another source (such as a how-to guide) documents that the
capability works, **do not** label the negative source "old tool", "older version", "earlier", or
invent a narrower scope ("outside X", "separate option") to make `disjoint_scope` or
`replaced_or_withdrawn` Yes. Unless the source's own wording explicitly states that it was replaced
or scopes itself to a disjoint version/plan, both answers are **No** and you **must** record the
disagreement as an `unfixed` conflict.

## 3. Record each conflict

Add one object to the `conflicts` list of `result.json` (or `new_conflicts` of
`merge_result_NN.json` in Stage 2) per conflict (the content below is fictional and only shows
the form):

```json
{
  "id": "S03-C1",
  "capability": "retention period for exported reports",
  "claims": [
    { "source": "<source id>", "line": 14, "quote": "Exported reports are automatically deleted after 30 days." },
    { "source": "<source id>", "line": 6, "quote": "Exported reports must be retained for at least 90 days." }
  ],
  "problem_description": "The retention guide says exported reports are deleted after 30 days; the security policy requires keeping them for at least 90 days.",
  "reason": "The retention guide (L14) gives a 30-day deletion for exported reports. The security policy (L6) requires a 90-day minimum for the same class of export. Neither text confines itself to another report class or period.",
  "severity": "medium",
  "state": "unfixed",
  "conflict_type": "fact"
}
```

- `id`: your shard or merge prefix plus a number (`S03-C1`, `MERGE_01-C1`). It must be unique and is what page anchors refer to.
- `capability`: the attribute in dispute, in a few words.
- `claims`: every side, two at least. `source` is the source id (or cite path) from the task sheet. `quote` is copied verbatim from the source, punctuation included, from the stated line. The compiler rejects a quote it cannot find. Two claims may come from the same source.
- `problem_description`: one sentence that says what each side claims.
- `reason`: one or two sentences with where the claims are (titles and lines) and why their scopes collide. State any gap in the evidence. Do not repeat the quotes; the page sentence carries them.
- `severity`: judge the worst plausible consequence of acting on the wrong claim.

| severity | when acting on the wrong claim … |
| --- | --- |
| `high` | affects external commitments, safety, permissions, privacy, compliance, money, or irreversible operations, or blocks other people's work |
| `medium` | affects internal decisions or execution and causes recoverable cost: rework, duplicated effort, inconsistent practice, scheduling |
| `low` | affects understanding but normally does not drive action, such as historical or background information |

Severity sets review priority; it never decides whether a conflict is repaired.

## 4. Type and state

Check in this order and use the first that applies:

- `human_conclusion`: a source contradicts a sentence protected by a human resolution in the existing Wiki. Keep the human conclusion and its record unchanged. Add a separate record with `state: "unfixed"`, anchored to the human conclusion. Do not add the source's claim to the page body.
- `opinion`: sources propose different answers to a question that needs a decision, and no applicable decision is available. Present the proposals with attribution and set `state: "unfixed"`.
- `fact`: incompatible facts or rules about the same subject under the same conditions. Always set `state: "unfixed"` — never auto-resolve or auto-fix conflicts during compilation; present every side with attribution and leave resolution to human reviewers.

A clearer explanation does not resolve a disagreement.

## 5. Put every conflict on a page

Each recorded conflict needs at least one page sentence that presents every side with
attribution and says that the sources do not settle it, wrapped in an anchor (see
`01_output_spec.md`). Put it on the page that carries the claim. The same conflict may be
anchored on more than one page.
