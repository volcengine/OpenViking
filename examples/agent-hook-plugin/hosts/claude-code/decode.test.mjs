import assert from "node:assert/strict";
import test from "node:test";

import { decode } from "./decode.mjs";

const jsonl = (records) => records.map((record) => JSON.stringify(record)).join("\n");

function visibleTurns(records) {
  return decode({ text: jsonl(records) }).turns
    .filter((turn) => turn.content)
    .map((turn) => ({ role: turn.role, content: turn.content }));
}

test("sends only human and legacy user prompts as user turns", () => {
  const records = [
    {
      type: "user",
      origin: { kind: "human" },
      message: { role: "user", content: "typed request" },
    },
    {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "assistant reply" }] },
    },
    {
      type: "user",
      origin: { kind: "task-notification" },
      message: { role: "user", content: "background task report" },
    },
    {
      type: "user",
      origin: { kind: "peer" },
      message: { role: "user", content: "message from another session" },
    },
    {
      type: "user",
      turnOrigin: "host_synthetic",
      promptSource: "sdk",
      message: { role: "user", content: "opening brief from parent session" },
    },
    {
      type: "user",
      isSidechain: true,
      message: { role: "user", content: "subagent brief from parent" },
    },
    {
      type: "user",
      isMeta: true,
      isSidechain: true,
      origin: { kind: "coordinator" },
      message: { role: "user", content: "coordinator follow-up" },
    },
    {
      type: "user",
      message: { role: "user", content: "legacy origin-less prompt" },
    },
  ];

  assert.deepEqual(visibleTurns(records), [
    { role: "user", content: "typed request" },
    { role: "assistant", content: "assistant reply" },
    { role: "user", content: "legacy origin-less prompt" },
  ]);
});

test("keeps host-authored turns counted so old cursors stay aligned", () => {
  const records = [
    {
      type: "user",
      origin: { kind: "human" },
      message: { role: "user", content: "first prompt" },
    },
    {
      type: "user",
      origin: { kind: "task-notification" },
      message: { role: "user", content: "subagent report" },
    },
    {
      type: "user",
      origin: { kind: "human" },
      message: { role: "user", content: "second prompt" },
    },
  ];
  const decoded = decode({ text: jsonl(records), cursor: { capturedTurnCount: 2 } });

  assert.deepEqual(
    decoded.turns.filter((turn) => turn.content).map((turn) => turn.content),
    ["second prompt"]
  );
  assert.deepEqual(decoded.cursorAfter(3), { capturedTurnCount: 3 });
});
