import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PLUGIN_CONTEXT_TAGS } from "../agent-hook-plugin/lib/plugin-tags.mjs";

test("native plugin markers match the gateway's packaged detection rules", () => {
  const gateway = JSON.parse(readFileSync(new URL("../../openviking_gateway/client-rules.json", import.meta.url), "utf8"));
  assert.deepEqual(PLUGIN_CONTEXT_TAGS, gateway.plugin_tags);
});
