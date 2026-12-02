import test from "node:test";
import assert from "node:assert/strict";
import { fitPluginMessages, stepMemoryBudget } from "./budget.mjs";

test("DSH meters the selected model and pending batch, with old-host fallback", async () => {
  let header;
  const ctx = {
    tokenMeter: { measure: (_session, value) => { header = value; return { totalTokens: 700 }; } },
    llm: { resolveModelInfo: async (provider, model) => {
      assert.equal(provider, "p");
      assert.equal(model, "new");
      return { context: { contextWindow: 1000 }, defaultMaxTokens: 100 };
    } },
  };
  const agent = { session: { requestHeader: () => ({ config: { provider: "p", model: "old" } }) }, options: {} };
  const budget = await stepMemoryBudget(ctx, agent, [{ role: "user", content: "pending" }], { provider: "p", model: "new" });
  assert.ok(budget > 100 && budget < 200);
  assert.equal(header.config.model, "new");
  assert.equal(agent.session.requestHeader().config.model, "old");
  assert.equal(await stepMemoryBudget({}, agent), undefined);
  assert.equal(await stepMemoryBudget({ ...ctx, tokenMeter: { measure: () => { throw Error("unavailable"); } } }, agent), undefined);
});

test("DSH wraps profile and recall in messages sharing the same budget", () => {
  const messages = [{ content: "profile" }, { content: "recall ".repeat(100) }];
  assert.deepEqual(fitPluginMessages(messages, 0), []);
  assert.deepEqual(fitPluginMessages(messages, 20), [messages[0]]);
  assert.deepEqual(fitPluginMessages(messages), messages);
});
