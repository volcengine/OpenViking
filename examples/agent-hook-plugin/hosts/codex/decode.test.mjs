import test from "node:test";
import assert from "node:assert/strict";
import { decode } from "./decode.mjs";

const cfg = { captureAssistantTurns: true, captureMode: "all" };

function rollout() {
  return [
    { type: "turn_context", payload: { turn_id: "t1" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "remember alpha" }] } },
    { type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", id: "cmd-1", command: "pwd", aggregated_output: "/tmp", status: "completed" } } },
    { type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", id: "cmd-2", command: "ls", aggregated_output: "alpha", status: "completed" } } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "old answer" }] } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "remember beta" }] } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "new answer" }] } },
  ];
}

test("maps an unversioned cursor by legacy turns across newly captured tool events", () => {
  const result = decode({
    text: JSON.stringify(rollout()),
    cursor: { capturedTurnCount: 2 },
    cfg,
  });

  assert.deepEqual(result.turns.map((turn) => turn.content), ["remember beta", "new answer"]);
});

