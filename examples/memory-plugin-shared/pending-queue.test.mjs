import assert from "node:assert/strict";
import fsPromises, { readdir, utimes } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";

import {
  claimForReplay,
  deferCommitBehindPendingWrites,
  enqueue,
  hasPendingWrites,
  incrementRetry,
  listPending,
  replayPending,
  releaseClaim,
} from "../agent-hook-plugin/lib/pending-queue.mjs";
import { createOvHttp } from "../agent-hook-plugin/lib/ov-http.mjs";
import { withMockOpenViking, withPendingDir, writeJson } from "./testing/support.mjs";

test("replayPending sends queued entries and removes them after success", async () => {
  await withPendingDir(async () => {
    const payload = { role: "assistant", content: "queued response" };
    await enqueue("addMessage", "queue-replay", payload);

    const calls = [];
    const result = await replayPending(async (path, init) => {
      calls.push({ path, init });
      return { ok: true };
    }, () => {});

    assert.deepEqual(result, { replayed: 1, failed: 0, skipped: 0, deferred: 0 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, "/api/v1/sessions/queue-replay/messages");
    assert.deepEqual(JSON.parse(calls[0].init.body), payload);
    assert.deepEqual(await listPending(), []);
  });
});

test("enqueue deduplicates identical payloads", async () => {
  await withPendingDir(async () => {
    const payload = { role: "user", parts: [{ type: "text", text: "same" }] };
    const first = await enqueue("addMessage", "queue-dedup", payload);
    const second = await enqueue("addMessage", "queue-dedup", payload);

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(second.deduped, true);
    assert.equal((await listPending()).length, 1);
  });
});

test("replayPending honors the per-run replay limit", async () => {
  await withPendingDir(async () => {
    process.env.OPENVIKING_PENDING_REPLAY_LIMIT = "1";
    await enqueue("addMessage", "queue-limit", { role: "user", content: "one" });
    await enqueue("addMessage", "queue-limit", { role: "user", content: "two" });

    const calls = [];
    const result = await replayPending(async (path, init) => {
      calls.push({ path, init });
      return { ok: true };
    }, () => {});

    assert.equal(result.replayed, 1);
    assert.equal(result.deferred, 1);
    assert.equal(calls.length, 1);
    assert.equal((await listPending()).length, 1);
  });
});

test("claimForReplay atomically claims a file only once", async () => {
  await withPendingDir(async (dir) => {
    await enqueue("commitSession", "queue-claim", {});
    const [{ filename }] = await listPending();

    const firstClaim = await claimForReplay(filename);
    const secondClaim = await claimForReplay(filename);

    assert.match(firstClaim, /\.processing$/);
    assert.equal(secondClaim, null);
    assert.deepEqual(await readdir(dir), [firstClaim]);
  });
});

test("pending-write checks follow a claimed message through retry and reclaim", { timeout: 20_000 }, async () => {
  await withPendingDir(async (dir) => {
    const sessionId = "retry-rename";
    await enqueue("addMessage", sessionId, { role: "user", content: "retry me" });
    const [{ filename, entry }] = await listPending();
    const claimed = await claimForReplay(filename);
    const originalReadFile = fsPromises.readFile;
    let reached;
    let release;
    const retry = `${entry.dedupKey}_1.json`;
    let retriedClaim;
    const readStarted = new Promise((resolve) => { reached = resolve; });
    const heldRead = new Promise((resolve) => { release = resolve; });
    fsPromises.readFile = async function (path, ...args) {
      if (path === join(dir, claimed)) {
        reached();
        await heldRead;
      }
      if (path === join(dir, retry) && !retriedClaim) {
        retriedClaim = await claimForReplay(retry);
        assert.match(retriedClaim, /\.processing$/);
      }
      return originalReadFile.call(this, path, ...args);
    };
    syncBuiltinESMExports();
    const checking = hasPendingWrites(sessionId);
    try {
      await Promise.race([
        readStarted,
        checking.then(() => { throw new Error("pending-write check completed without reading the claimed message"); }),
      ]);
      assert.equal(await incrementRetry(claimed, entry), true);
      release();

      assert.equal(await checking, true);
      assert.equal(await hasPendingWrites("another-session"), false);
      assert.deepEqual(await readdir(dir), [retriedClaim]);
    } finally {
      release();
      await checking.catch(() => {});
      fsPromises.readFile = originalReadFile;
      syncBuiltinESMExports();
    }
  });
});

for (const type of ["addMessage", "commitSession"]) {
  test(`replayPending keeps an old ${type} backlog claimed during its HTTP request`, { timeout: 20_000 }, async () => {
    await withPendingDir(async (dir) => {
      const payload = type === "addMessage" ? { role: "user", content: "backlog" } : { keep_recent_count: 0 };
      const queued = await enqueue(type, "queue-old-backlog", payload);
      const old = new Date(Date.now() - 11 * 60_000);
      await utimes(join(dir, queued.path), old, old);

      let arrived;
      let release;
      const firstArrived = new Promise((resolve) => { arrived = resolve; });
      const held = new Promise((resolve) => { release = resolve; });
      let count = 0;
      await withMockOpenViking(async (req, res) => {
        for await (const chunk of req) {} // Drain the real HTTP request body.
        if (++count === 1) {
          arrived();
          await held;
        }
        writeJson(res, { status: "ok", result: {} });
      }, async (baseUrl, requests) => {
        const fetchJSON = createOvHttp({ baseUrl }, { defaultTimeoutMs: 10_000 });
        const first = replayPending(fetchJSON, () => {});
        let waitTimer;
        const deadline = new Promise((resolve, reject) => {
          waitTimer = setTimeout(() => reject(new Error("timed out waiting for the replay request")), 5_000);
        });
        let second;
        try {
          await Promise.race([
            firstArrived,
            first.then(() => { throw new Error("replay completed without sending the queued operation"); }),
            deadline,
          ]);
          second = await replayPending(fetchJSON, () => {});
        } finally {
          clearTimeout(waitTimer);
          release();
        }
        const firstResult = await first;

        assert.equal(requests.length, 1);
        assert.equal(firstResult.replayed, 1);
        assert.equal(second.replayed, 0);
        assert.deepEqual(await listPending(), []);
      });
    });
  });
}

async function queueWrites(sessionId, count, createdAt) {
  for (let i = 0; i < count; i++) {
    await enqueue("addMessage", sessionId, { role: "user", content: `parked ${i}` }, {
      createdAt: createdAt + i,
    });
  }
}

async function queueOrder(options) {
  return (await listPending(options)).map(({ entry }) => [entry.type, entry.sessionId]);
}

async function withMessageReplayHeld(onHeld, onReleased, options = {}) {
  let arrived;
  let release;
  const messageArrived = new Promise((resolve) => { arrived = resolve; });
  const held = new Promise((resolve) => { release = resolve; });
  await withMockOpenViking(async (req, res) => {
    for await (const chunk of req) {}
    if (req.url.endsWith("/messages")) {
      arrived();
      await held;
    }
    writeJson(res, { status: "ok", result: {} });
  }, async (baseUrl, requests) => {
    const fetchJSON = createOvHttp({ baseUrl }, { defaultTimeoutMs: 10_000 });
    const first = replayPending(fetchJSON, () => {}, options);
    try {
      await Promise.race([
        messageArrived,
        first.then(() => { throw new Error("replay completed without sending the queued message"); }),
      ]);
      await onHeld(fetchJSON, requests);
    } finally {
      release();
      await first;
    }
    await onReleased(fetchJSON, requests);
  });
}

for (const sameSession of [true, false]) {
  test(sameSession
    ? "a direct commit waits for its session's in-flight message and keeps its future queue position"
    : "a direct commit is not blocked by another session's in-flight message", { timeout: 20_000 }, async () => {
    await withPendingDir(async () => {
      const writeSession = "in-flight-session";
      const commitSession = sameSession ? writeSession : "idle-session";
      const messagePath = `/api/v1/sessions/${writeSession}/messages`;
      const commitPath = `/api/v1/sessions/${commitSession}/commit`;
      const createdAt = Date.now() + 60_000;
      await enqueue("addMessage", writeSession, { role: "user", content: "in flight" }, { createdAt });

      await withMessageReplayHeld(async (fetchJSON, requests) => {
        const deferred = await deferCommitBehindPendingWrites(fetchJSON, commitSession);
        if (deferred === null) {
          await fetchJSON(commitPath, { method: "POST", body: "{}" });
        }

        assert.deepEqual(requests.map(({ path }) => path), sameSession ? [messagePath] : [messagePath, commitPath]);
        if (sameSession) {
          assert.equal(deferred?.ok, true);
          const pending = await listPending();
          assert.deepEqual(pending.map(({ entry }) => [entry.type, entry.sessionId]), [["commitSession", commitSession]]);
          assert.ok(pending[0].entry.createdAt > createdAt);
        } else {
          assert.equal(deferred, null);
          assert.deepEqual(await listPending(), []);
        }
      }, async (fetchJSON, requests) => {
        await replayPending(fetchJSON, () => {});
        assert.deepEqual(requests.map(({ path }) => path), [messagePath, commitPath]);
        assert.deepEqual(await listPending(), []);
      });
    });
  });
}

test("a second drainer defers a queued commit while its session's message is in flight", { timeout: 20_000 }, async () => {
  await withPendingDir(async (dir) => {
    const options = { pendingDir: join(dir, "profile") };
    const sessionId = "concurrent-replay";
    const createdAt = Date.now() + 60_000;
    await enqueue("addMessage", sessionId, { role: "user", content: "in flight" }, { ...options, createdAt });
    await enqueue("commitSession", sessionId, {}, { ...options, createdAt: createdAt + 1 });

    await withMessageReplayHeld(async (fetchJSON, requests) => {
      const second = await replayPending(fetchJSON, () => {}, options);
      assert.equal(second.replayed, 0);
      assert.deepEqual(requests.map(({ path }) => path), [`/api/v1/sessions/${sessionId}/messages`]);
      assert.deepEqual(await queueOrder(options), [["commitSession", sessionId]]);
    }, async (fetchJSON, requests) => {
      assert.deepEqual(requests.map(({ path }) => path), [
        `/api/v1/sessions/${sessionId}/messages`,
        `/api/v1/sessions/${sessionId}/commit`,
      ]);
      assert.deepEqual(await listPending(options), []);
    }, options);
  });
});

test("a deferred commit leaves the replay limit available for another session", async () => {
  await withPendingDir(async () => {
    const sessionId = "commit-before-write";
    await queueWrites(sessionId, 1, Date.now() - 2000);
    const [{ filename }] = await listPending();
    const claimed = await claimForReplay(filename);
    assert.ok(claimed);
    await enqueue("commitSession", sessionId, {}, { createdAt: Date.now() - 1000 });
    await queueWrites("other-session", 1, Date.now());
    const calls = [];
    const fetchJSON = async (path) => {
      calls.push(path);
      return { ok: true };
    };

    const first = await replayPending(fetchJSON, () => {}, { limit: 1 });
    assert.equal(first.replayed, 1);
    assert.deepEqual(calls, ["/api/v1/sessions/other-session/messages"]);
    assert.deepEqual(await queueOrder(), [["commitSession", sessionId]]);

    await releaseClaim(claimed);
    const second = await replayPending(fetchJSON, () => {}, { limit: 2 });
    assert.equal(second.replayed, 2);
    assert.deepEqual(calls, [
      "/api/v1/sessions/other-session/messages",
      `/api/v1/sessions/${sessionId}/messages`,
      `/api/v1/sessions/${sessionId}/commit`,
    ]);
    assert.deepEqual(await listPending(), []);
  });
});

test("a commit goes out directly when its session has no queued writes", async () => {
  await withPendingDir(async () => {
    await queueWrites("other-session", 1, Date.now());
    const calls = [];
    const deferred = await deferCommitBehindPendingWrites(async (path) => {
      calls.push(path);
      return { ok: true };
    }, "idle-session");

    assert.equal(deferred, null);
    assert.deepEqual(calls, []);
    assert.deepEqual(await queueOrder(), [["addMessage", "other-session"]]);
  });
});

test("a commit waits for its session's queued writes to replay first", async () => {
  await withPendingDir(async () => {
    await queueWrites("parked-session", 2, Date.now());
    const calls = [];
    const deferred = await deferCommitBehindPendingWrites(async (path) => {
      calls.push(path);
      return { ok: true };
    }, "parked-session");

    assert.equal(deferred, null);
    assert.deepEqual(calls, Array(2).fill("/api/v1/sessions/parked-session/messages"));
    assert.deepEqual(await listPending(), []);
  });
});

test("a commit that cannot follow its writes now is queued behind them, replacing an older one", async () => {
  await withPendingDir(async () => {
    // A commit left over from an earlier failure, and writes stamped ahead of
    // the clock the way a failed batch remainder is.
    await enqueue("commitSession", "down-session", {}, { createdAt: Date.now() - 1000 });
    await queueWrites("down-session", 3, Date.now() + 60_000);

    const deferred = await deferCommitBehindPendingWrites(
      async () => ({ ok: false, status: 503 }),
      "down-session",
    );

    assert.equal(deferred.ok, true);
    assert.deepEqual(await queueOrder(), [
      ...Array(3).fill(["addMessage", "down-session"]),
      ["commitSession", "down-session"],
    ]);

    const calls = [];
    await replayPending(async (path) => {
      calls.push(path);
      return { ok: true };
    }, () => {});
    assert.deepEqual(calls, [
      ...Array(3).fill("/api/v1/sessions/down-session/messages"),
      "/api/v1/sessions/down-session/commit",
    ]);
  });
});
