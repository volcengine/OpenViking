// Regression guards for the 2026-12-05 bootstrap-stall incident:
// a 21k-entry ~/.openviking/pending backlog made EVERY per-directory
// plugin bootstrap await replayPending (read+parse of the whole queue +
// sequential replays), so paleo's daemon timed out its 10s app.agents
// probe and paleo-code took minutes to start. The fixes under test here:
//   1. replayPending runs in the BACKGROUND of sessionManager.init(),
//      never awaited on the factory's critical path;
//   2. listPending is bounded (limit) and mtime-ordered - it must not
//      read/parse the whole queue;
//   3. enqueue() caps queue growth (OPENVIKING_PENDING_MAX_TOTAL).
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile, utimes, readdir } from "node:fs/promises"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const P = await import("../lib/shared/pending-queue.mjs")

async function withPendingDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "ov-pending-guard-"))
  const prev = process.env.OPENVIKING_PENDING_DIR
  process.env.OPENVIKING_PENDING_DIR = dir
  try {
    return await fn(dir)
  } finally {
    if (prev === undefined) delete process.env.OPENVIKING_PENDING_DIR
    else process.env.OPENVIKING_PENDING_DIR = prev
    await rm(dir, { recursive: true, force: true })
  }
}

async function putEntry(dir, key, { ageDays = 0, retries = 0, corrupt = false, type = "addMessage" } = {}) {
  const name = `${key}_${retries}.json`
  const body = corrupt
    ? ""
    : JSON.stringify({
        type,
        sessionId: "s-" + key.slice(-4),
        payload: { role: "user", content: "x" },
        createdAt: Date.now() - ageDays * 86400000,
        retries,
        dedupKey: key,
      })
  await writeFile(join(dir, name), body)
  const t = (Date.now() - ageDays * 86400000) / 1000
  await utimes(join(dir, name), t, t)
  return name
}

const DAY = 86400000

test("memory-session.init() never awaits replayPending on the factory path", async () => {
  const src = await readFile(fileURLToPath(new URL("../lib/memory-session.mjs", import.meta.url)), "utf-8")
  // Backgrounded form: assignment to the module-level in-flight handle.
  assert.match(src, /replayInFlight\s*=\s*replayPending\(/, "replayPending must run backgrounded via replayInFlight")
  assert.doesNotMatch(
    src,
    /await\s+replayPending\(/,
    "replayPending must never be awaited on any path (init or event handlers)",
  )
})

test("listPending is bounded by limit and ordered oldest-first by mtime", async () => {
  await withPendingDir(async (dir) => {
    for (let i = 0; i < 10; i++) {
      await putEntry(dir, `k${String(i).padStart(60, "0")}`, { ageDays: 10 - i })
    }
    const got = await P.listPending({ limit: 3 })
    assert.equal(got.length, 3)
    // Oldest three (ageDays 10, 9, 8) - createdAt ascending.
    const ages = got.map((e) => Math.round((Date.now() - e.entry.createdAt) / DAY))
    assert.deepEqual(ages, [10, 9, 8])
  })
})

test("replayPending prunes retry-exhausted entries by filename without fetching", async () => {
  await withPendingDir(async (dir) => {
    process.env.OPENVIKING_PENDING_MAX_RETRIES = "3"
    try {
      const exhausted1 = await putEntry(dir, "a".padEnd(60, "0"), { ageDays: 20, retries: 3 })
      const exhausted2 = await putEntry(dir, "b".padEnd(60, "0"), { ageDays: 20, retries: 5 })
      await putEntry(dir, "c".padEnd(60, "0"), { ageDays: 1, retries: 0 })
      await putEntry(dir, "d".padEnd(60, "0"), { ageDays: 30, corrupt: true })

      const calls = []
      const fetchJSON = async (url) => {
        calls.push(url)
        return { ok: true }
      }
      const res = await P.replayPending(fetchJSON, () => {})
      const left = await readdir(dir)
      assert.ok(!left.includes(exhausted1) && !left.includes(exhausted2), "exhausted entries must be purged by filename")
      assert.ok(res.skipped >= 2)
      // Corrupt entry is invisible to replay but reclaimed by cleanStale's
      // mtime purge (age 30d > 7d TTL) within the same replay pass.
      assert.equal(left.filter((f) => f.startsWith("d")).length, 0, "corrupt stale entry must be purged by mtime")
      assert.equal(calls.length, 1, "only the one live entry may hit the network")
    } finally {
      delete process.env.OPENVIKING_PENDING_MAX_RETRIES
    }
  })
})

test("enqueue caps queue growth via OPENVIKING_PENDING_MAX_TOTAL", async () => {
  await withPendingDir(async (dir) => {
    process.env.OPENVIKING_PENDING_MAX_TOTAL = "3"
    try {
      const results = []
      for (let i = 0; i < 5; i++) {
        results.push(await P.enqueue("addMessage", `s${i}`, { role: "user", content: `m${i}` }))
      }
      assert.deepEqual(results.map((r) => r.ok), [true, true, true, false, false])
      assert.equal(results[3].capped, true)
      assert.equal((await readdir(dir)).length, 3)
    } finally {
      delete process.env.OPENVIKING_PENDING_MAX_TOTAL
    }
  })
})
