import test from "node:test";
import assert from "node:assert/strict";
import { TakeoverCore } from "../lib/takeover-core.mjs";

function makeBranch(turnCount, prefix = "e") {
  const entries = [];
  for (let i = 1; i <= turnCount; i++) {
    entries.push({
      type: "message",
      id: `${prefix}-u${i}`,
      message: { role: "user", content: `question ${i}`, timestamp: i * 2 - 1 },
    });
    entries.push({
      type: "message",
      id: `${prefix}-a${i}`,
      message: { role: "assistant", content: `answer ${i}`, timestamp: i * 2 },
    });
  }
  return entries;
}

function makeIo(overrides = {}) {
  let time = 1_000;
  return {
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
    syncBranch: async () => ({ added: 0, tokens: 0, allDelivered: true }),
    flush: async () => true,
    getWatermark: () => 0,
    getDropped: () => 0,
    commit: async () => ({
      status: "accepted",
      effective_enable_working_memory: true,
      archived: true,
      task_id: "t-1",
      archive_uri: "viking://user/x/sessions/s/history/archive_001",
    }),
    readArchiveOverview: async () => "Summary of earlier turns.",
    archiveState: async () => "completed",
    persist: () => {},
    log: () => {},
    ...overrides,
  };
}

test("TakeoverCore awaits async getBranch() getter during onTurnSynced and commitAndAdvance", async () => {
  const branch = makeBranch(4);
  let getterCalls = 0;
  const asyncGetter = async () => {
    getterCalls += 1;
    await Promise.resolve();
    return branch;
  };

  const mgr = new TakeoverCore({
    config: {
      takeoverEnabled: true,
      takeoverTokenThreshold: 10,
      takeoverKeepRecentTurns: 2,
    },
    io: makeIo(),
  });

  const advanced = await mgr.onTurnSynced(25, asyncGetter);
  assert.equal(advanced, true);
  assert.equal(mgr.state.coveredUserTurns, 2);
  assert.ok(getterCalls >= 2, `expected fresh re-read across commit, got ${getterCalls}`);
});

test("TakeoverCore preserves fresh async branch check and abandons advance after branch switch", async () => {
  const initialBranch = makeBranch(4, "old");
  const switchedBranch = makeBranch(2, "new");
  let activeBranch = initialBranch;

  const mgr = new TakeoverCore({
    config: {
      takeoverEnabled: true,
      takeoverTokenThreshold: 10,
      takeoverKeepRecentTurns: 2,
    },
    io: makeIo({
      commit: async () => {
        // Simulate a /tree branch switch while the commit is in flight.
        activeBranch = switchedBranch;
        return {
          status: "accepted",
          effective_enable_working_memory: true,
          archived: true,
          task_id: "t-2",
          archive_uri: "viking://user/x/sessions/s/history/archive_002",
        };
      },
    }),
  });

  const advanced = await mgr.commitAndAdvance(async () => activeBranch);
  assert.equal(advanced, false);
  assert.equal(mgr.state.coveredUserTurns, 0);
  assert.equal(mgr.state.pendingArchive, null);
});

test("TakeoverCore awaits async getBranch() getter in resumePending and handleBeforeCompact", async () => {
  const branch = makeBranch(4);
  let overviewReady = false;
  const syncedBranches = [];

  const mgr = new TakeoverCore({
    config: {
      takeoverEnabled: true,
      takeoverTokenThreshold: 10,
      takeoverKeepRecentTurns: 2,
      takeoverOverviewPollMax: 1,
      takeoverOverviewPollMs: 0,
    },
    io: makeIo({
      syncBranch: async (b) => {
        syncedBranches.push(b);
        return { added: 0, tokens: 0, allDelivered: true };
      },
      readArchiveOverview: async () => (overviewReady ? "Ready summary." : ""),
      archiveState: async () => "processing",
    }),
  });

  const first = await mgr.commitAndAdvance(async () => branch);
  assert.equal(first, false);
  assert.ok(mgr.state.pendingArchive, "expected pending archive while overview is processing");

  overviewReady = true;
  const resumed = await mgr.resumePending(async () => branch);
  assert.equal(resumed, true);
  assert.equal(mgr.state.coveredUserTurns, 2);

  const compactResult = await mgr.handleBeforeCompact(
    { firstKeptEntryId: "e-u3", tokensBefore: 500 },
    async () => branch,
  );
  assert.ok(compactResult?.compaction?.summary);
  assert.equal(syncedBranches.at(-1), branch);
});

test("TakeoverCore keeps legacy sync getBranch() compatible and handles rejected async getters", async () => {
  const branch = makeBranch(4);
  const syncMgr = new TakeoverCore({
    config: {
      takeoverEnabled: true,
      takeoverTokenThreshold: 10,
      takeoverKeepRecentTurns: 2,
    },
    io: makeIo(),
  });
  assert.equal(await syncMgr.commitAndAdvance(() => branch), true);

  const errMgr = new TakeoverCore({
    config: {
      takeoverEnabled: true,
      takeoverTokenThreshold: 10,
      takeoverKeepRecentTurns: 2,
    },
    io: makeIo(),
  });
  const ok = await errMgr.commitAndAdvance(async () => {
    throw new Error("boom");
  });
  assert.equal(ok, false);
  assert.equal(errMgr.state.coveredUserTurns, 0);
});
