import test from "node:test";
import assert from "node:assert/strict";
import { estimateContextTokens, fitContextBlocks, limitTaggedContext, remainingContextTokens } from "../agent-hook-plugin/lib/context-budget.mjs";
import { buildRecallBlockDetailed } from "../agent-hook-plugin/lib/recall-core.mjs";

test("unknown usage differs from zero and input caps do not reserve output twice", () => {
  assert.equal(remainingContextTokens({ contextWindow: 1000, usedTokens: null }), undefined);
  assert.equal(remainingContextTokens({ contextWindow: 1000, usedTokens: 0, outputTokens: 100 }), 900);
  assert.equal(remainingContextTokens({ contextWindow: 1000, inputLimit: 600, usedTokens: 500, outputTokens: 100 }), 100);
  assert.equal(remainingContextTokens({ contextWindow: 1000, usedTokens: 1100 }), 0);
  assert.equal(remainingContextTokens({ usedTokens: 0 }), undefined);
  assert.equal(remainingContextTokens({ contextWindow: 0, usedTokens: 0 }), 0);
  assert.equal(remainingContextTokens({ contextWindow: 1000, inputLimit: 0, usedTokens: 0 }), 0);
  assert.ok(estimateContextTokens("画像".repeat(100)) > 200);
});

test("profile and historical recall share one budget without slicing wrappers", () => {
  const block = text => `<openviking-context>${text}</openviking-context>`;
  const profile = block("profile");
  const messages = [
    { role: "system", content: profile + "\nbase instructions" },
    { role: "user", content: [{ type: "text", text: block("historic memory") + "\nold question" }] },
    { role: "user", content: [{ type: "text", text: block("fresh memory") + "\nnew question" }] },
  ];
  const base = estimateContextTokens([
    { role: "system", content: "base instructions" },
    { role: "user", content: [{ type: "text", text: "old question" }] },
    { role: "user", content: [{ type: "text", text: "new question" }] },
  ]);
  const budget = base + estimateContextTokens(profile + "\n\n") + 4;
  const limited = limitTaggedContext(messages, { contextWindow: budget, outputTokens: 0 });
  assert.match(limited[0].content, /profile/);
  assert.equal(limited[1].content[0].text, "old question");
  assert.equal(limited[2].content[0].text, "new question");
  assert.ok(estimateContextTokens(limited) <= budget);
  assert.match(messages[1].content[0].text, /historic memory/);
  assert.deepEqual(fitContextBlocks([profile], 0), [""]);
  assert.deepEqual(limitTaggedContext(messages, {}), messages);
});

test("dynamic recall caps requests, keeps config immutable and rejects oversized server output", async () => {
  const cfg = { recallMaxTokens: 1600, recallMaxTokensConfigured: false };
  const bodies = [];
  let rendered = "- valid memory";
  const fetch = async (_path, init) => {
    bodies.push(JSON.parse(init.body));
    return { ok: true, result: { rendered } };
  };
  assert.equal((await buildRecallBlockDetailed(fetch, cfg, "question", { availableTokens: 63 })).stage, "budget_exhausted");
  assert.equal(bodies.length, 0);
  const result = await buildRecallBlockDetailed(fetch, cfg, "question", { availableTokens: 200 });
  assert.ok(result.block);
  assert.ok(bodies[0].max_tokens < 200);
  assert.equal(cfg.recallMaxTokens, 1600);
  rendered = "超大记忆".repeat(300);
  assert.equal((await buildRecallBlockDetailed(fetch, cfg, "question", { availableTokens: 200 })).block, "");
  await buildRecallBlockDetailed(fetch, cfg, "question");
  assert.equal(bodies.at(-1).max_tokens, undefined);
});

test("legacy peer recall uses the remaining budget after primary peer injection", async () => {
  const requests = [];
  const result = await buildRecallBlockDetailed(async (_path, init, options) => {
    requests.push({ body: JSON.parse(init.body), peer: options.actorPeerId });
    return { ok: true, result: { rendered: "- peer memory" } };
  }, { recallPeerScope: "actor" }, "question", {
    actorPeerId: "new", legacyPeerId: "old", availableTokens: 200,
  });
  assert.ok(result.block);
  assert.equal(requests.length, 1);
  assert.ok(estimateContextTokens(result.block) <= 200);
});
