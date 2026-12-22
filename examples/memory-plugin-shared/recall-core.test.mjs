import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveKnobs } from "../agent-hook-plugin/lib/config-schema.mjs";
import {
  buildContextSearchBody,
  buildRecallEndpointBody,
  buildRecallBlock,
  buildRecallBlockDetailed,
  buildServerAssembledBlock,
  contextRequestTimeoutMs,
  downgradeToRecallBody,
  estimateTokens,
  postRecall,
  readPeerScopeDowngrade,
} from "../agent-hook-plugin/lib/recall-core.mjs";

async function tempPath(name) {
  const dir = await mkdtemp(join(tmpdir(), "ov-recall-"));
  return join(dir, name);
}

test("context requests preserve the configured recall width and server budget", () => {
  const body = buildContextSearchBody({
    recallLimit: 1,
    recallLimitConfigured: true,
    recallMaxTokens: 800,
    recallMaxTokensConfigured: true,
    recallCompressMaxInputChars: 18000,
  });

  assert.equal(Object.values(body.quotas).reduce((sum, quota) => sum + quota, 0), 6);
  assert.equal(body.quotas.resources, 1);
  assert.equal(body.quotas.skills, 1);
  assert.equal(body.max_tokens, 800);
  assert.equal(body.purpose, "coding");
});

test("shared auto recall uses a 30-day event decay protection period by default", () => {
  const { settings } = resolveKnobs({ harness: "codex" });
  assert.equal(buildContextSearchBody(settings).events_time_decay_protection, "30d");
  const { settings: magpie } = resolveKnobs({ harness: "magpie" });
  assert.equal(buildContextSearchBody(magpie).events_time_decay_protection, undefined);
});

test("explicit event decay settings override the default protection period", () => {
  const cli = { name: "cli", data: { recallEventsDecayProtection: "7d" } };
  const disabled = resolveKnobs({
    layers: [cli],
    env: { OPENVIKING_RECALL_EVENTS_DECAY_PROTECTION: "off" },
  }).settings;
  assert.equal(buildContextSearchBody(disabled).events_time_decay_protection, undefined);
  assert.equal(buildContextSearchBody(resolveKnobs({ layers: [cli] }).settings).events_time_decay_protection, "7d");
  assert.equal(buildContextSearchBody({ recallEventsDecayProtection: "0" }).events_time_decay_protection, "0");
});

test("context search reports an unknown parameter without retrying", async () => {
  const calls = [];
  const events = [];
  const query = "最近一次部署故障怎么处理的？";
  const message = "Invalid request parameters: events_time_decay_protection: Extra inputs are not permitted";
  const result = await buildRecallBlockDetailed(async (path, init) => {
    calls.push({ path, body: JSON.parse(init.body) });
    return {
      ok: false,
      status: 400,
      error: { message, details: { validation_errors: [
        { loc: ["body", "events_time_decay_protection"], type: "extra_forbidden" },
      ] } },
    };
  }, { ...resolveKnobs().settings, recallPeerScope: "actor" }, query, {
    actorPeerId: "current-peer",
    legacyPeerId: "old-peer",
    log: (event, data) => events.push({ event, data }),
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/api/v1/search/search");
  assert.equal(calls[0].body.events_time_decay_protection, "30d");
  assert.equal(calls[0].body.query, query);
  assert.equal(result.stage, "request_rejected");
  assert.equal(result.block, "");
  assert.equal(result.error, `OpenViking auto recall failed (HTTP 400): ${message}`);
  assert.deepEqual(events, [{ event: "recall_context_request_rejected", data: { status: 400, message } }]);
});

test("context requests omit defaults owned by the server", () => {
  const body = buildContextSearchBody({
    recallLimit: 10,
    recallLimitConfigured: false,
    recallMaxTokens: 1600,
    recallMaxTokensConfigured: false,
    recallQueryExpansion: "auto",
    recallQueryExpansionConfigured: false,
    recallCompressMaxBullets: 6,
    recallCompressMaxBulletsConfigured: false,
  }, { sessionId: "cx-defaults" });

  assert.equal(body.limit, undefined);
  assert.equal(body.quotas, undefined);
  assert.equal(body.max_tokens, undefined);
  assert.equal(body.query_expansion, undefined);
  assert.equal(body.rewrite_max_bullets, undefined);
  assert.equal(body.purpose, "coding");
  assert.equal(body.score_threshold, 0.35);
  assert.equal(body.session_id, "cx-defaults");
  assert.equal(body.dedup_turns, 5);
});

test("coding-agent fallback recall explicitly uses the 0.35 threshold", () => {
  const body = buildRecallEndpointBody({});

  assert.equal(body.min_score, 0.35);
});

test("buildRecallBlock injects context assembled by the server", async () => {
  const calls = [];
  const block = await buildRecallBlock(async (path, init) => {
    calls.push({ path, body: init?.body ? JSON.parse(init.body) : null });
    return {
      ok: true,
      result: {
        rendered: '<memory uri="viking://user/default/memories/a.md" type="events">body</memory>',
        entries: [{ uri: "viking://user/default/memories/a.md" }],
        stats: { used_tokens: 42, rewrite: "off" },
      },
    };
  }, { recallMaxTokens: 1600 }, "hello world");

  assert.equal(calls[0].path, "/api/v1/search/search");
  assert.equal(calls[0].body.mode, "context");
  assert.equal(calls[0].body.limit, undefined);
  assert.equal(calls[0].body.max_tokens, undefined);
  assert.match(block, /^<openviking-context>/);
  assert.match(block, /viking:\/\/user\/default\/memories\/a\.md/);
  assert.match(block, /<\/openviking-context>$/);
  // Recalled history is labelled as internal context, not external evidence.
  assert.match(block, /this user's own saved history/);
  assert.match(block, /not an external source or established fact/);
});

test("a server-side digest outlasts the ordinary request timeout", async () => {
  const timeouts = [];
  const fetchJSON = async (path, init, options) => {
    timeouts.push(options?.timeoutMs);
    return {
      ok: true,
      result: { rendered: '<memory uri="viking://a">body</memory>', entries: [{ uri: "viking://a" }] },
    };
  };

  const cfg = { timeoutMs: 15000, recallRewrite: "server" };
  await buildRecallBlock(fetchJSON, cfg, "hello");
  await buildRecallBlock(fetchJSON, { timeoutMs: 15000 }, "hello");

  // The server pipeline is serial: the 5s expansion fuse, retrieval and body
  // reads all run before the 30s rewrite fuse even starts, so covering the
  // rewrite alone still aborts requests that stayed inside every server budget.
  assert.ok(
    timeouts[0] > 35000,
    `deadline must outlast both server fuses plus the work between, got ${timeouts[0]}`,
  );
  assert.equal(timeouts[1], undefined);
  assert.equal(
    contextRequestTimeoutMs({ ...cfg, recallContextTimeoutMs: 50000 }, { rewrite: true }),
    50000,
  );
});

test("the deadline follows the stages the request actually asks for", async () => {
  const cfg = { timeoutMs: 5000 };

  // A bare retrieval spends no server fuse, so the caller keeps its own budget.
  assert.equal(contextRequestTimeoutMs(cfg, {}), undefined);
  assert.equal(contextRequestTimeoutMs(cfg, { session_id: "s", query_expansion: "off" }), undefined);

  // A session engages query expansion, which the server defaults to "auto".
  // Without headroom a 5s caller aborts a request the expansion fuse alone may
  // consume, then falls back to the path with no dedup and no expansion.
  const withSession = contextRequestTimeoutMs(cfg, { session_id: "s" });
  assert.ok(withSession > 5000, `expansion needs headroom over the caller budget, got ${withSession}`);

  // A digest costs the rewrite fuse on top of everything above it.
  const withRewrite = contextRequestTimeoutMs(cfg, { session_id: "s", rewrite: true });
  assert.ok(withRewrite > withSession, "a digest must outlast a plain expanded request");
});

test("explicit recall context timeout applies without rewrite or expansion", () => {
  const timeout = contextRequestTimeoutMs(
    { recallContextTimeoutMs: 25000, timeoutMs: 15000 },
    { session_id: "s1", query_expansion: "off" },
  );

  assert.equal(timeout, 25000);
});

test("buildRecallBlock prefers a cited server digest", async () => {
  const block = await buildRecallBlock(async () => ({
    ok: true,
    result: {
      rendered: '<memory uri="viking://a">body</memory>',
      digest: "OpenViking memory digest:\n- fact 来源：viking://a",
      entries: [{ uri: "viking://a" }],
      stats: { rewrite: "ok" },
    },
  }), {}, "hello");

  assert.match(block, /OpenViking memory digest:/);
  assert.doesNotMatch(block, /<memory /);
});

test("buildRecallBlock injects nothing when server compression finds no relevant memory", async () => {
  const block = await buildRecallBlock(async () => ({
    ok: true,
    result: {
      rendered: '<memory uri="viking://a">irrelevant body</memory>',
      digest: "",
      entries: [{ uri: "viking://a" }],
      stats: { rewrite: "no_relevant" },
    },
  }), { recallRewrite: "server" }, "hello");

  assert.equal(block, null);
});

test("buildRecallBlock uses local compression when configured", async () => {
  const digestCachePath = await tempPath("recall-digest.json");
  const block = await buildRecallBlock(async () => ({
    ok: true,
    result: {
      rendered: `<memory uri="viking://a">${"x".repeat(2000)}</memory>`,
      entries: [{ uri: "viking://a" }],
      stats: {},
    },
  }), { recallRewrite: "client" }, "hello", {
    digestCachePath,
    runCompressor: async () => "- local fact 来源：viking://a",
  });

  assert.match(block, /OpenViking memory digest:/);
  assert.match(block, /local fact/);
});

test("buildRecallBlock injects nothing when local compression finds no relevant memory", async () => {
  const digestCachePath = await tempPath("recall-digest.json");
  const block = await buildRecallBlock(async () => ({
    ok: true,
    result: {
      rendered: `<memory uri="viking://a">${"irrelevant ".repeat(200)}</memory>`,
      entries: [{ uri: "viking://a" }],
      stats: {},
    },
  }), { recallRewrite: "client" }, "hello", {
    digestCachePath,
    runCompressor: async () => "NO_RELEVANT_MEMORY",
  });

  assert.equal(block, null);
});

test("context search does not fall back when the server rejects the mode parameter", async () => {
  const result = await buildRecallBlockDetailed(async (path) => {
    assert.equal(path, "/api/v1/search/search");
    return { ok: false, status: 400, error: { message: "Extra inputs: mode" } };
  }, {}, "hello");

  assert.equal(result.stage, "request_rejected");
});

test("context search reports a 422 without retrying", async () => {
  const result = await buildRecallBlockDetailed(async (path) => {
    assert.equal(path, "/api/v1/search/search");
    return { ok: false, status: 422, error: "bad query" };
  }, {}, "hello");

  assert.equal(result.stage, "request_rejected");
});

test("buildRecallBlock falls back to find when neither context endpoint works", async () => {
  const calls = [];
  const fetchJSON = async (path) => {
    calls.push(path);
    if (path === "/api/v1/search/search") return { ok: false, status: 503 };
    if (path === "/api/v1/search/recall") return { ok: false, status: 404 };
    if (path === "/api/v1/system/status") return { ok: true, result: { user: "default" } };
    if (path.startsWith("/api/v1/fs/ls")) return { ok: true, result: [] };
    if (path === "/api/v1/search/find") {
      return {
        ok: true,
        result: {
          memories: [{
            uri: "viking://user/default/memories/events/a.md",
            score: 0.9,
            abstract: "x".repeat(1200),
            level: 1,
            category: "events",
          }],
          skills: [],
        },
      };
    }
    return { ok: false, status: 404 };
  };

  const block = await buildRecallBlock(fetchJSON, {
    recallLimit: 1,
    recallMaxContentChars: 500,
    recallTokenBudget: 20,
    scoreThreshold: 0.35,
    recallPreferAbstract: true,
  }, "what happened yesterday");

  assert.ok(calls.includes("/api/v1/search/find"));
  assert.match(block, /^<openviking-context>/);
  assert.match(block, /\[memory 90%\]/);
});

function recordingFetch(responses) {
  const sent = [];
  const queue = [...responses];
  return {
    sent,
    fetchJSON: async (_path, init) => {
      sent.push(JSON.parse(init.body));
      return queue.shift() ?? { ok: true, status: 200, result: {} };
    },
  };
}

test("postRecall drops peer_scope only when the server rejects the field itself", async () => {
  const memoPath = await tempPath("peer-scope.json");
  const { sent, fetchJSON } = recordingFetch([
    { ok: false, status: 422, error: "unexpected keyword argument 'peer_scope'" },
    { ok: true, status: 200, result: {} },
  ]);

  const res = await postRecall(fetchJSON, { query: "q", peer_scope: "actor" }, { peerScopeMemoPath: memoPath });

  assert.equal(res.ok, true);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].peer_scope, "actor");
  assert.equal(sent[1].peer_scope, undefined);

  const memo = await readPeerScopeDowngrade(memoPath);
  assert.equal(memo.scope, "actor");
  assert.equal(memo.status, 422);
});

test("postRecall keeps peer_scope when a 400 is about something else", async () => {
  const memoPath = await tempPath("peer-scope.json");
  const { sent, fetchJSON } = recordingFetch([
    { ok: false, status: 400, error: "query must not be empty" },
  ]);

  const res = await postRecall(fetchJSON, { query: "", peer_scope: "actor" }, { peerScopeMemoPath: memoPath });

  assert.equal(res.ok, false);
  assert.equal(sent.length, 1, "an unrelated 400 must not be retried at a wider scope");
  assert.equal(await readPeerScopeDowngrade(memoPath), null);
});

test("a remembered downgrade skips the rejected request on later turns", async () => {
  const memoPath = await tempPath("peer-scope.json");
  const first = recordingFetch([
    { ok: false, status: 400, error: "extra fields not permitted" },
    { ok: true, status: 200, result: {} },
  ]);
  await postRecall(first.fetchJSON, { query: "q", peer_scope: "actor" }, { peerScopeMemoPath: memoPath });

  const second = recordingFetch([{ ok: true, status: 200, result: {} }]);
  await postRecall(second.fetchJSON, { query: "q", peer_scope: "actor" }, { peerScopeMemoPath: memoPath });

  assert.equal(second.sent.length, 1);
  assert.equal(second.sent[0].peer_scope, undefined);
});

test("a request without peer_scope is never retried", async () => {
  const memoPath = await tempPath("peer-scope.json");
  const { sent, fetchJSON } = recordingFetch([{ ok: false, status: 422, error: "extra fields not permitted" }]);

  await postRecall(fetchJSON, { query: "q" }, { peerScopeMemoPath: memoPath });

  assert.equal(sent.length, 1);
});

function legacyFlowFetch({ stat = { ok: true, result: { isDir: true } }, primaryResult, legacyResult, record }) {
  return async (path, init, options) => {
    const actor = options?.actorPeerId || "";
    const body = init?.body ? JSON.parse(init.body) : null;
    record.push({ path, actor, body });
    if (path.startsWith("/api/v1/fs/stat")) return stat;
    const result = actor === "-Users-x-src-r" ? legacyResult : primaryResult;
    return { ok: true, result };
  };
}

const ACTOR = "github.com-o-r";
const LEGACY = "-Users-x-src-r";
const primaryEntry = {
  uri: `viking://user/u/peers/${ACTOR}/memories/p.md`,
  category: "events", detail: "overview", score: 0.9, text: "primary fact",
};
const legacyEntry = {
  uri: `viking://user/u/peers/${LEGACY}/memories/old.md`,
  category: "events", detail: "overview", score: 0.8,
  text: 'legacy fact citing <memory uri="viking://x"> inline',
};

function renderedOf(entries) {
  return entries.map((entry) => `<memory uri="${entry.uri}">${entry.text}</memory>`).join("\n");
}

test("under actor scope, recall merges the old peer into one wrapper without a second session", async () => {
  const record = [];
  const foreign = { uri: "viking://user/u/memories/shared.md", text: "shared root echo" };
  const otherPeer = { uri: `viking://user/u/peers/${LEGACY}-other/memories/x.md`, text: "prefix trap peer" };
  const dup = { ...primaryEntry, text: "duplicated primary" };
  const fetchJSON = legacyFlowFetch({
    record,
    primaryResult: { rendered: renderedOf([primaryEntry]), entries: [primaryEntry], stats: {} },
    legacyResult: { rendered: renderedOf([legacyEntry, foreign, otherPeer, dup]), entries: [legacyEntry, foreign, otherPeer, dup], stats: {} },
  });

  const block = await buildRecallBlock(fetchJSON, { recallPeerScope: "actor" }, "hello", {
    actorPeerId: ACTOR,
    legacyPeerId: LEGACY,
    sessionId: "cx-merge",
  });

  const probe = record.find(({ path }) => path.startsWith("/api/v1/fs/stat"));
  assert.equal(probe.actor, LEGACY);
  assert.match(probe.path, /peers%2F|peers\//);
  const searches = record.filter(({ path }) => path === "/api/v1/search/search");
  assert.deepEqual(searches.map(({ actor }) => actor), [ACTOR, LEGACY]);
  assert.equal(searches[0].body.session_id, "cx-merge");
  assert.equal(searches[1].body.session_id, undefined);
  assert.equal(searches[1].body.dedup_turns, undefined);
  assert.equal(searches[1].body.query_expansion, undefined);
  // The second recall asks the server to skip what the first one already covers.
  assert.ok(searches[1].body.exclude_uris.includes("viking://~/memories"));
  assert.ok(searches[1].body.exclude_uris.includes(primaryEntry.uri));
  assert.ok(searches[1].body.max_tokens < 1600, "the legacy pass spends only the remaining budget");

  assert.equal(block.match(/<openviking-context>/g).length, 1, "one wrapper for both recalls");
  assert.equal(block.match(/<\/openviking-context>/g).length, 1);
  assert.match(block, /primary fact/);
  assert.match(block, /legacy fact citing/);
  // A body that mentions the envelope is escaped forward, never cut by pattern.
  assert.match(block, /citing <\\memory uri="viking:\/\/x"> inline/);
  assert.doesNotMatch(block, /shared root echo/);
  assert.doesNotMatch(block, /prefix trap peer/);
  assert.doesNotMatch(block, /duplicated primary/);
});

test("a legacy probe answered 404 skips the second recall entirely", async () => {
  const record = [];
  const fetchJSON = legacyFlowFetch({
    record,
    stat: { ok: false, status: 404 },
    primaryResult: { rendered: renderedOf([primaryEntry]), entries: [primaryEntry], stats: {} },
    legacyResult: { rendered: renderedOf([legacyEntry]), entries: [legacyEntry], stats: {} },
  });

  const block = await buildRecallBlock(fetchJSON, { recallPeerScope: "actor" }, "hello", {
    actorPeerId: ACTOR,
    legacyPeerId: LEGACY,
  });

  assert.equal(record.filter(({ path }) => path === "/api/v1/search/search").length, 1);
  assert.match(block, /primary fact/);
  assert.doesNotMatch(block, /legacy fact/);
});

test("legacy recall drops unverified rendered text when entries are empty, skips non-dir stat cleanly, and keeps public return shapes", async () => {
  const record = [];
  const events = [];
  const nonDirFetch = legacyFlowFetch({
    record,
    stat: { ok: true, status: 200, result: { isDir: false } },
    primaryResult: { rendered: renderedOf([primaryEntry]), entries: [primaryEntry], stats: {} },
    legacyResult: { rendered: renderedOf([legacyEntry]), entries: [legacyEntry], stats: {} },
  });
  const skipped = await buildRecallBlockDetailed(nonDirFetch, { recallPeerScope: "actor" }, "hello", {
    actorPeerId: ACTOR,
    legacyPeerId: LEGACY,
    log: (event, data) => events.push({ event, data }),
  });
  assert.equal(record.filter(({ path }) => path === "/api/v1/search/search").length, 1);
  assert.equal(events.filter(({ event }) => event === "recall_legacy_peer_probe_skipped").length, 0);
  assert.equal("entries" in skipped, false);

  const emptyEntriesFetch = legacyFlowFetch({
    record: [],
    primaryResult: { rendered: renderedOf([primaryEntry]), entries: [primaryEntry], stats: {} },
    legacyResult: { rendered: '<memory uri="viking://user/u/memories/leaked.md">LEAKED_SHARED</memory>', entries: [], stats: {} },
  });
  const filtered = await buildRecallBlockDetailed(emptyEntriesFetch, { recallPeerScope: "actor" }, "hello", {
    actorPeerId: ACTOR,
    legacyPeerId: LEGACY,
  });
  assert.doesNotMatch(filtered.block, /LEAKED_SHARED/);
  assert.equal("entries" in filtered, false);

  const block = await buildServerAssembledBlock(async () => ({
    ok: true,
    result: { rendered: renderedOf([primaryEntry]), entries: [primaryEntry], stats: {} },
  }), {}, "hello");
  assert.equal(typeof block, "string");
  assert.match(block, /primary fact/);
});

for (const status of [403, 500]) {
  test(`a legacy probe answered ${status} skips the second recall but says why`, async () => {
    const record = [];
    const events = [];
    const fetchJSON = legacyFlowFetch({
      record,
      stat: { ok: false, status },
      primaryResult: { rendered: renderedOf([primaryEntry]), entries: [primaryEntry], stats: {} },
      legacyResult: { rendered: renderedOf([legacyEntry]), entries: [legacyEntry], stats: {} },
    });

    const block = await buildRecallBlock(fetchJSON, { recallPeerScope: "actor" }, "hello", {
      actorPeerId: ACTOR,
      legacyPeerId: LEGACY,
      log: (event, data) => events.push({ event, data }),
    });

    assert.equal(record.filter(({ path }) => path === "/api/v1/search/search").length, 1);
    assert.match(block, /primary fact/);
    assert.deepEqual(events.filter(({ event }) => event === "recall_legacy_peer_probe_skipped"), [
      { event: "recall_legacy_peer_probe_skipped", data: { legacyPeerId: LEGACY, status } },
    ]);
  });
}

for (const status of [405, 501]) {
  test(`a legacy probe answered ${status} means an old server, so the recall still runs`, async () => {
    const record = [];
    const fetchJSON = legacyFlowFetch({
      record,
      stat: { ok: false, status },
      primaryResult: { rendered: renderedOf([primaryEntry]), entries: [primaryEntry], stats: {} },
      legacyResult: { rendered: renderedOf([legacyEntry]), entries: [legacyEntry], stats: {} },
    });

    const block = await buildRecallBlock(fetchJSON, { recallPeerScope: "actor" }, "hello", {
      actorPeerId: ACTOR,
      legacyPeerId: LEGACY,
    });

    assert.equal(record.filter(({ path }) => path === "/api/v1/search/search").length, 2);
    assert.match(block, /legacy fact/);
  });
}

test("caller excludes fill the server's 200 cap, and the client filter still drops the rest", async () => {
  const record = [];
  const callerExcludes = Array.from({ length: 200 }, (_, i) => `viking://user/u/memories/ex${i}.md`);
  const dup = { ...primaryEntry, text: "duplicated primary" };
  const excludedLegacy = {
    uri: `viking://user/u/peers/${LEGACY}/memories/ex0.md`, text: "caller excluded legacy",
  };
  const fetchJSON = legacyFlowFetch({
    record,
    primaryResult: { rendered: renderedOf([primaryEntry]), entries: [primaryEntry], stats: {} },
    legacyResult: {
      rendered: renderedOf([legacyEntry, dup, excludedLegacy]),
      entries: [legacyEntry, dup, excludedLegacy],
      stats: {},
    },
  });

  const block = await buildRecallBlock(fetchJSON, { recallPeerScope: "actor" }, "hello", {
    actorPeerId: ACTOR,
    legacyPeerId: LEGACY,
    excludeUris: [`viking://user/u/peers/${LEGACY}/memories/ex0.md`, ...callerExcludes.slice(1)],
  });

  const legacySearch = record.filter(({ path }) => path === "/api/v1/search/search")[1];
  assert.equal(legacySearch.body.exclude_uris.length, 200, "caller exclusions own the cap");
  assert.ok(!legacySearch.body.exclude_uris.includes("viking://~/memories"), "the cap crowds the shared roots out server-side");
  assert.ok(!legacySearch.body.exclude_uris.includes(primaryEntry.uri), "and the URIs the primary already injected");
  assert.match(block, /legacy fact/);
  assert.doesNotMatch(block, /duplicated primary/, "the client filter applies what the cap crowded out");
  assert.doesNotMatch(block, /caller excluded legacy/);
});

test("the shared roots and seen URIs follow caller exclusions in order", () => {
  const body = buildContextSearchBody({}, {
    excludeUris: ["viking://user/u/memories/caller.md"],
    legacyOnly: true,
    seenUris: new Set(["viking://user/u/peers/a/memories/seen.md"]),
  });

  assert.deepEqual(body.exclude_uris, [
    "viking://user/u/memories/caller.md",
    "viking://~/memories",
    "viking://~/resources",
    "viking://~/skills",
    "viking://resources",
    "viking://agent/skills",
    "viking://user/u/peers/a/memories/seen.md",
  ]);
});

test("trimmed detail=uri legacy entries re-render as self-closing memory tags", async () => {
  const uriOnlyLegacy = {
    uri: `viking://user/u/peers/${LEGACY}/memories/index.md`,
    category: "experiences",
    detail: "uri",
    score: 0.72,
  };
  const shared = { uri: "viking://user/u/memories/shared.md", category: "experiences", detail: "abstract", score: 0.9, text: "shared echo" };
  const record = [];
  const fetchJSON = legacyFlowFetch({
    record,
    primaryResult: { rendered: renderedOf([primaryEntry]), entries: [primaryEntry], stats: {} },
    legacyResult: {
      rendered: `<memory uri="${shared.uri}">shared echo</memory>\n<memory uri="${uriOnlyLegacy.uri}" type="experiences" score="0.72" detail="uri" />`,
      entries: [shared, uriOnlyLegacy],
      stats: {},
    },
  });

  const block = await buildRecallBlock(fetchJSON, { recallPeerScope: "actor" }, "hello", {
    actorPeerId: ACTOR,
    legacyPeerId: LEGACY,
  });

  assert.match(
    block,
    /<memory uri="viking:\/\/user\/u\/peers\/-Users-x-src-r\/memories\/index\.md" type="experiences" score="0\.72" detail="uri" \/>/,
  );
  assert.doesNotMatch(block, /detail="uri">\s*viking:\/\//);
  assert.doesNotMatch(block, /shared echo/);
});

test("reused clients cache definitive legacy peer stat probes per fetchJSON", async () => {
  const record = [];
  const fetchJSON = legacyFlowFetch({
    record,
    stat: { ok: false, status: 404 },
    primaryResult: { rendered: renderedOf([primaryEntry]), entries: [primaryEntry], stats: {} },
    legacyResult: { rendered: renderedOf([legacyEntry]), entries: [legacyEntry], stats: {} },
  });

  await buildRecallBlock(fetchJSON, { recallPeerScope: "actor" }, "first", { actorPeerId: ACTOR, legacyPeerId: LEGACY });
  await buildRecallBlock(fetchJSON, { recallPeerScope: "actor" }, "second", { actorPeerId: ACTOR, legacyPeerId: LEGACY });

  assert.equal(record.filter(({ path }) => path.startsWith("/api/v1/fs/stat")).length, 1);
  assert.equal(record.filter(({ path }) => path === "/api/v1/search/search").length, 2);
});

test("the deprecated recall endpoint and downgrade body omit exclude_uris while client filtering still drops shared hits", async () => {
  assert.equal("exclude_uris" in buildRecallEndpointBody({}), false);
  const downgraded = downgradeToRecallBody({ query: "q", max_tokens: 800, exclude_uris: ["viking://a"] }, {});
  assert.equal("exclude_uris" in downgraded, false);

  const recallBodies = [];
  const shared = { uri: "viking://user/u/memories/shared.md", type: "events", mode: "summary", summary: "SHARED_ON_RECALL" };
  const oldPeer = { uri: `viking://user/u/peers/${LEGACY}/memories/old.md`, type: "events", mode: "summary", summary: "OLD_ON_RECALL" };
  const fetchJSON = async (path, init, options) => {
    const actor = options?.actorPeerId || "";
    if (path === "/api/v1/search/search") return { ok: false, status: 404 };
    if (path.startsWith("/api/v1/fs/stat")) return { ok: true, result: { isDir: true } };
    if (path === "/api/v1/search/recall") {
      recallBodies.push(JSON.parse(init.body));
      return {
        ok: true,
        result: actor === LEGACY
          ? { rendered: renderedOf([shared, oldPeer]), entries: [shared, oldPeer] }
          : { rendered: renderedOf([primaryEntry]), entries: [primaryEntry] },
      };
    }
    return { ok: false, status: 404 };
  };

  const block = await buildRecallBlock(fetchJSON, { recallPeerScope: "actor" }, "hello", {
    actorPeerId: ACTOR,
    legacyPeerId: LEGACY,
    excludeUris: ["viking://user/u/memories/caller.md"],
  });

  assert.equal(recallBodies.length, 2);
  assert.ok(recallBodies.every((body) => !("exclude_uris" in body)));
  assert.match(block, /OLD_ON_RECALL/);
  assert.doesNotMatch(block, /SHARED_ON_RECALL/);
});

test("raw find applies the legacy whitelist and exclusions before the limit slice", async () => {
  const validLegacy = { uri: `viking://user/u/peers/${LEGACY}/memories/old.md`, score: 0.7, level: 1, abstract: "old peer memory" };
  const legacyFindItems = [
    { uri: "viking://user/u/memories/shared.md", score: 0.99, level: 1, abstract: "shared echo" },
    { uri: `viking://user/u/peers/${LEGACY}-other/memories/x.md`, score: 0.98, level: 1, abstract: "prefix trap" },
    { uri: `viking://user/u/peers/${LEGACY}/memories/secret.md`, score: 0.97, level: 1, abstract: "caller excluded" },
    validLegacy,
  ];
  const fetchJSON = async (path, init, options) => {
    const actor = options?.actorPeerId || "";
    const body = init?.body ? JSON.parse(init.body) : {};
    if (body.mode === "context") return { ok: false, status: 503 };
    if (path === "/api/v1/search/recall") return { ok: false, status: 404 };
    if (path.startsWith("/api/v1/fs/stat")) return { ok: true, result: { isDir: true } };
    if (path === "/api/v1/system/status") return { ok: true, result: { user: "u" } };
    if (path.startsWith("/api/v1/fs/ls")) return { ok: true, result: [] };
    if (path === "/api/v1/search/find") {
      const memories = body.target_uri.endsWith("/memories")
        ? (actor === LEGACY ? legacyFindItems : [{ uri: `viking://user/u/peers/${ACTOR}/memories/p.md`, score: 0.9, level: 1, abstract: "primary memory" }])
        : [];
      return { ok: true, result: { memories, skills: [] } };
    }
    return { ok: false, status: 404 };
  };

  const block = await buildRecallBlock(fetchJSON, {
    recallPeerScope: "actor",
    recallLimit: 2,
    recallPreferAbstract: true,
  }, "what did we decide", {
    actorPeerId: ACTOR,
    legacyPeerId: LEGACY,
    excludeUris: [`viking://user/u/peers/${LEGACY}/memories/secret.md`],
  });

  assert.match(block, /primary memory/);
  assert.match(block, /old peer memory/, "the valid legacy entry survives below the noise");
  assert.doesNotMatch(block, /shared echo/);
  assert.doesNotMatch(block, /prefix trap/);
  assert.doesNotMatch(block, /caller excluded/);
});

test("local compression runs on entries already filtered to the legacy peer", async () => {
  const record = [];
  const prompts = [];
  const foreign = { uri: "viking://user/u/memories/shared.md", text: "FOREIGN_SHARED_TEXT" };
  const legacyValid = { ...legacyEntry, text: "VALID_LEGACY_TEXT" };
  const fetchJSON = legacyFlowFetch({
    record,
    primaryResult: {
      rendered: renderedOf([primaryEntry]),
      entries: [primaryEntry],
      digest: "- primary digest fact",
      stats: { rewrite: "ok" },
    },
    legacyResult: { rendered: renderedOf([legacyValid, foreign]), entries: [legacyValid, foreign], stats: {} },
  });

  const block = await buildRecallBlock(fetchJSON, {
    recallPeerScope: "actor",
    recallRewrite: "client",
    recallCompressMinInputChars: 0,
  }, "remember the old decision", {
    actorPeerId: ACTOR,
    legacyPeerId: LEGACY,
    digestCachePath: await tempPath("digest.json"),
    localCompressorAvailable: true,
    runCompressor: async (prompt) => { prompts.push(prompt); return `- compressed legacy ${legacyValid.uri}`; },
  });

  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /VALID_LEGACY_TEXT/);
  assert.doesNotMatch(prompts[0], /FOREIGN_SHARED_TEXT/, "filtered entries never reach the compressor");
  assert.match(block, /compressed legacy/);
});

test("a primary recall that spent the budget never probes the legacy peer", async () => {
  const record = [];
  const fatEntry = { ...primaryEntry, text: "x".repeat(6000) };
  const fetchJSON = legacyFlowFetch({
    record,
    primaryResult: { rendered: `<memory uri="${fatEntry.uri}">${"x".repeat(6000)}</memory>`, entries: [fatEntry], stats: {} },
    legacyResult: { rendered: renderedOf([legacyEntry]), entries: [legacyEntry], stats: {} },
  });

  const block = await buildRecallBlock(fetchJSON, { recallPeerScope: "actor" }, "hello", {
    actorPeerId: ACTOR,
    legacyPeerId: LEGACY,
  });

  assert.equal(record.filter(({ path }) => path.startsWith("/api/v1/fs/stat")).length, 0, "no probe once the budget is spent");
  assert.equal(record.filter(({ path }) => path === "/api/v1/search/search").length, 1);
  assert.match(block, /^<openviking-context>/);
});

test("under the default scope the server's own sweep covers it, so nothing extra is sent", async () => {
  const asked = [];
  const fetchJSON = async (_path, _init, options) => {
    asked.push(options?.actorPeerId || "");
    return { ok: true, result: { rendered: '<memory uri="viking://a">body</memory>', entries: [{ uri: "viking://a" }] } };
  };

  await buildRecallBlock(fetchJSON, { recallPeerScope: "all" }, "hello", {
    actorPeerId: "github.com-o-r",
    legacyPeerId: "-Users-x-src-r",
  });

  assert.deepEqual(asked, ["github.com-o-r"]);
});

test("a legacy id equal to the effective one is not asked twice", async () => {
  const asked = [];
  const fetchJSON = async (_path, _init, options) => {
    asked.push(options?.actorPeerId || "");
    return { ok: true, result: { rendered: '<memory uri="viking://a">body</memory>', entries: [{ uri: "viking://a" }] } };
  };

  await buildRecallBlock(fetchJSON, { recallPeerScope: "actor" }, "hello", {
    actorPeerId: "same",
    legacyPeerId: "same",
  });

  assert.deepEqual(asked, ["same"]);
});

function fallbackFetch(memories) {
  return async (path) => {
    if (path === "/api/v1/search/search") return { ok: false, status: 503 };
    if (path === "/api/v1/search/recall") return { ok: false, status: 404 };
    if (path === "/api/v1/search/find") return { ok: true, result: { memories, skills: [] } };
    return { ok: false, status: 404 };
  };
}

test("empty context distinguishes failed retrieval from a clean miss", async () => {
  const events = [];
  const recall = (errors) => buildRecallBlockDetailed(async (path) => {
    assert.equal(path, "/api/v1/search/search");
    return { ok: true, result: { entries: [], rendered: "", stats: { retrieval_errors: errors } } };
  }, {}, "hello", { log: (event, data) => events.push({ event, data }) });

  const miss = await recall([]);
  assert.equal(miss.stage, "no_results");
  assert.equal(miss.error, undefined);

  const failed = await recall(["TimeoutError: private backend details"]);
  assert.equal(failed.stage, "retrieval_failed");
  assert.equal(failed.block, "");
  assert.match(failed.error, /retrieval/i);
  assert.doesNotMatch(JSON.stringify({ failed, events }), /private backend details/);
});

test("empty context with entries and retrieval errors is not a clean miss", async () => {
  const events = [];
  const result = await buildRecallBlockDetailed(async (path) => {
    assert.equal(path, "/api/v1/search/search");
    return {
      ok: true,
      result: {
        entries: [{ uri: "viking://a/b.md" }],
        rendered: "",
        stats: { retrieval_errors: ["TimeoutError"] },
      },
    };
  }, {}, "hello", { log: (event, data) => events.push({ event, data }) });

  assert.equal(result.stage, "retrieval_failed");
  assert.equal(result.block, "");
  assert.match(result.error, /retrieval/i);
  assert.ok(events.some(({ event }) => event === "recall_context_degraded"));
});

test("deprecated /recall fallback reports empty results with retrieval errors", async () => {
  const events = [];
  const result = await buildRecallBlockDetailed(async (path) => {
    if (path === "/api/v1/search/search") return { ok: false, status: 404 };
    assert.equal(path, "/api/v1/search/recall");
    return {
      ok: true,
      result: { entries: [], rendered: "", stats: { retrieval_errors: ["TimeoutError"] } },
    };
  }, {}, "hello", { log: (event, data) => events.push({ event, data }) });

  assert.equal(result.stage, "retrieval_failed");
  assert.equal(result.block, "");
  assert.match(result.error, /retrieval/i);
  assert.ok(events.some(({ event }) => event === "recall_context_degraded"));
});

test("partial retrieval keeps the server block and reports degradation", async () => {
  const events = [];
  const result = await buildRecallBlockDetailed(async () => ({
    ok: true,
    result: { rendered: "surviving memory", stats: { retrieval_errors: ["TimeoutError"] } },
  }), {}, "hello", { log: (event, data) => events.push({ event, data }) });

  assert.equal(result.stage, "server_assembled");
  assert.match(result.block, /surviving memory/);
  assert.ok(events.some(({ event }) => event === "recall_context_degraded"));
});

test("a legacy peer hit keeps the primary retrieval diagnostic", async () => {
  const result = await buildRecallBlockDetailed(async (path, _init, options) => {
    if (path.startsWith("/api/v1/fs/stat")) {
      return { ok: true, status: 200, result: { isDir: true } };
    }
    return {
      ok: true,
      result: options.actorPeerId === "current"
        ? { stats: { retrieval_errors: ["TimeoutError"] } }
        : {
          rendered: '<memory uri="viking://user/u/peers/old/memories/a.md">legacy memory</memory>',
          entries: [{
            uri: "viking://user/u/peers/old/memories/a.md",
            category: "memory",
            text: "legacy memory",
          }],
        },
    };
  }, { recallPeerScope: "actor" }, "hello", { actorPeerId: "current", legacyPeerId: "old" });

  assert.match(result.block, /legacy memory/);
  assert.match(result.error, /retrieval/i);
});

test("a server-assembled block reports itself as one budgeted unit", async () => {
  const detailed = await buildRecallBlockDetailed(async () => ({
    ok: true,
    result: { rendered: "- viking://a/b.md — body", entries: [{ uri: "viking://a/b.md" }], stats: {} },
  }), {}, "hello");

  assert.equal(detailed.stage, "server_assembled");
  assert.equal(detailed.contentCount, 1);
  assert.equal(detailed.hintCount, 0);
  assert.equal(detailed.budgetUsed, estimateTokens(detailed.block));
});

test("the ranked fallback reports what fitted the budget and what degraded", async () => {
  const detailed = await buildRecallBlockDetailed(fallbackFetch([
    { uri: "viking://user/default/memories/entities/a.md", score: 0.9, abstract: "x".repeat(500), level: 1 },
    { uri: "viking://user/default/memories/entities/b.md", score: 0.9, abstract: "y".repeat(500), level: 1 },
  ]), {
    recallTokenBudget: 200,
    recallMaxContentChars: 500,
    recallPreferAbstract: true,
  }, "what happened");

  assert.equal(detailed.stage, "ranked");
  const visibleContent = ["x".repeat(500), "y".repeat(500)].filter((text) => detailed.block.includes(text));
  const citedUris = [...detailed.block.matchAll(/viking:\/\/[^\s<>]+/g)].map((match) => match[0]);
  assert.equal(detailed.contentCount, visibleContent.length);
  assert.equal(detailed.hintCount, citedUris.length - visibleContent.length);
  assert.equal(detailed.budgetUsed, estimateTokens(detailed.block));
  assert.ok(detailed.budgetUsed <= 200, "budget includes the wrapper, citations, and body");
});

test("an empty recall says whether the server had nothing or the threshold took it", async () => {
  const nothing = await buildRecallBlockDetailed(fallbackFetch([]), {}, "hello");
  const belowThreshold = await buildRecallBlockDetailed(fallbackFetch([
    { uri: "viking://user/default/memories/entities/a.md", score: 0.1, abstract: "barely related", level: 1 },
  ]), {}, "hello");

  assert.equal(nothing.stage, "no_results");
  assert.equal(nothing.block, "");
  assert.equal(belowThreshold.stage, "filtered_out");
  assert.equal(await buildRecallBlock(fallbackFetch([]), {}, "hello"), null);
});

for (const source of ["context", "legacy"]) {
  test(`${source} recall keeps a server digest in client mode without recompressing`, async () => {
    const paths = [];
    let compressorCalls = 0;
    const recalled = await buildRecallBlockDetailed(async (path) => {
      paths.push(path);
      if (source === "legacy" && path === "/api/v1/search/search") return { ok: false, status: 404 };
      return { ok: true, result: {
        rendered: "RAW_CONTENT_SHOULD_NOT_APPEAR",
        digest: "- server fact viking://user/default/memories/a.md",
        entries: [{ uri: "viking://user/default/memories/a.md", text: "raw fact" }],
        stats: { rewrite: "ok" },
      } };
    }, { recallRewrite: "client", recallCompressMinInputChars: 0 }, "remember fact", {
      digestCachePath: await tempPath("digest.json"),
      localCompressorAvailable: true,
      runCompressor: async () => { compressorCalls++; return "- unwanted local rewrite"; },
    });
    assert.equal(compressorCalls, 0);
    assert.match(recalled.block, /server fact/);
    assert.doesNotMatch(recalled.block, /RAW_CONTENT_SHOULD_NOT_APPEAR/);
    assert.equal(paths.length, source === "context" ? 1 : 2);
  });

  test(`${source} no_relevant neither compresses nor falls back to raw entries`, async () => {
    const paths = [];
    let compressorCalls = 0;
    const recalled = await buildRecallBlockDetailed(async (path) => {
      paths.push(path);
      if (source === "legacy" && path === "/api/v1/search/search") return { ok: false, status: 404 };
      return { ok: true, result: {
        rendered: "RAW_IRRELEVANT_CONTENT",
        entries: [{ uri: "viking://user/default/memories/a.md", text: "raw fact" }],
        stats: { rewrite: "no_relevant" },
      } };
    }, { recallRewrite: "client", recallCompressMinInputChars: 0 }, "unrelated question", {
      localCompressorAvailable: true,
      runCompressor: async () => { compressorCalls++; return "- unwanted local rewrite"; },
    });
    assert.equal(compressorCalls, 0);
    assert.equal(recalled.block, "");
    assert.equal(paths.length, source === "context" ? 1 : 2);
  });
}

test("legacy recall feeds normalized entries to the shared local compressor", async () => {
  const uri = "viking://user/default/memories/editor.md";
  const prompts = [];
  const recallBodies = [];
  const recalled = await buildRecallBlockDetailed(async (path, init) => {
    if (path === "/api/v1/search/search") return { ok: false, status: 404 };
    assert.equal(path, "/api/v1/search/recall");
    recallBodies.push(JSON.parse(init.body));
    return { ok: true, result: {
      rendered: `LEGACY_FULL_CONTENT ${uri}`,
      entries: [{ uri, type: "preferences", mode: "summary", summary: "Vim" }],
    } };
  }, { recallRewrite: "client", recallCompressMinInputChars: 0 }, "preferred editor", {
    digestCachePath: await tempPath("digest.json"),
    localCompressorAvailable: true,
    excludeUris: ["viking://user/default/memories/other.md"],
    runCompressor: async (prompt) => { prompts.push(prompt); return `- Choose Vim ${uri}`; },
  });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /LEGACY_FULL_CONTENT/);
  assert.equal("exclude_uris" in recallBodies[0], false);
  assert.match(recalled.block, /Choose Vim/);
  assert.match(recalled.block, /viking:\/\/user\/default\/memories\/editor\.md/);
});

test("raw fallback compresses bounded full content before injection truncation", async () => {
  const uri = "viking://user/default/memories/detail.md";
  const prompts = [];
  const recalled = await buildRecallBlockDetailed(async (path, init) => {
    if (path === "/api/v1/search/search" || path === "/api/v1/search/recall") return { ok: false, status: 404 };
    if (path === "/api/v1/search/find") {
      const body = JSON.parse(init.body);
      return { ok: true, result: { memories: body.target_uri.endsWith("/memories")
        ? [{ uri, level: 2, score: 0.9, abstract: "short summary" }] : [], skills: [] } };
    }
    if (path.startsWith("/api/v1/content/read?")) return { ok: true,
      result: `${"x".repeat(320)}DETAIL_AFTER_INJECTION_LIMIT${"y".repeat(5000)}OUTSIDE_COMPRESSION_BUDGET` };
    assert.fail(`unexpected request ${path}`);
  }, {
    recallRewrite: "client", recallCompressMinInputChars: 0,
    recallMaxContentChars: 80, recallCompressMaxInputChars: 1200, recallTokenBudget: 200,
  }, "use the full detail", {
    digestCachePath: await tempPath("digest.json"),
    localCompressorAvailable: true,
    runCompressor: async (prompt) => { prompts.push(prompt); return `- retained detail ${uri}`; },
  });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /DETAIL_AFTER_INJECTION_LIMIT/);
  assert.doesNotMatch(prompts[0], /OUTSIDE_COMPRESSION_BUDGET/);
  assert.match(recalled.block, /retained detail/);
});

for (const user of ["zeus", "default"]) {
  test(`raw session recall retries without session and keeps explicit ${user} then home alias`, async () => {
    const requests = [];
    const uri = `viking://user/${user}/memories/fact.md`;
    const recalled = await buildRecallBlockDetailed(async (path, init) => {
      const body = init?.body ? JSON.parse(init.body) : {};
      if (path === "/api/v1/search/recall" || body.mode === "context") return { ok: false, status: 404 };
      assert.equal(path, "/api/v1/search/search");
      requests.push(body);
      const hit = !body.session_id && body.target_uri === "viking://~/memories";
      return { ok: true, result: { memories: hit
        ? [{ uri, score: 0.9, level: 1, abstract: "recovered memory" }] : [], skills: [] } };
    }, { user, recallPreferAbstract: true }, "recover the fact", {
      sessionId: "cx-shared-session",
    });
    const memoryRequests = requests.filter((body) => body.target_uri.endsWith("/memories"));
    assert.deepEqual(memoryRequests.map((body) => [body.target_uri, body.session_id || ""]), [
      [`viking://user/${user}/memories`, "cx-shared-session"],
      ["viking://~/memories", "cx-shared-session"],
      [`viking://user/${user}/memories`, ""],
      ["viking://~/memories", ""],
    ]);
    assert.match(recalled.block, /recovered memory/);
  });
}

test("raw session recall uses find when the search endpoint is unsupported", async () => {
  const requests = [];
  const recalled = await buildRecallBlockDetailed(async (path, init) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    if (body.mode === "context" || path === "/api/v1/search/recall") return { ok: false, status: 404 };
    requests.push({ path, body });
    if (path === "/api/v1/search/search") return { ok: false, status: 405 };
    assert.equal(path, "/api/v1/search/find");
    return { ok: true, result: { memories: body.target_uri.endsWith("/memories")
      ? [{ uri: "viking://user/default/memories/a.md", score: 0.9, level: 1, abstract: "old server fact" }]
      : [], skills: [] } };
  }, { recallPreferAbstract: true }, "old server fact", {
    sessionId: "cx-old-server",
  });
  assert.ok(requests.some(({ path, body }) => path.endsWith("/search") && body.session_id === "cx-old-server"));
  assert.ok(requests.some(({ path }) => path.endsWith("/find")));
  assert.match(recalled.block, /old server fact/);
});


for (const textLength of [20, 500]) {
  test(`raw fallback charges long URI citations and ${textLength}-character bodies to its whole-block budget`, async () => {
    const items = Array.from({ length: 10 }, (_, index) => ({
      uri: `viking://user/default/memories/${"long-path/".repeat(40)}${index}.md`,
      abstract: `body-${index}-${"x".repeat(textLength)}`,
      score: 0.9,
      level: 1,
    }));
    const recalled = await buildRecallBlockDetailed(fallbackFetch(items), {
      recallTokenBudget: 200, recallLimit: 10, recallMaxContentChars: 1000,
      recallPreferAbstract: true,
    }, "use remembered details");
    assert.ok(recalled.block, "at least one complete URI fits the budget");
    assert.ok(estimateTokens(recalled.block) <= 200, "URI-only hints cannot bypass the budget");
    assert.equal(recalled.budgetUsed, estimateTokens(recalled.block));
    const citedUris = [...recalled.block.matchAll(/viking:\/\/[^\s<>]+/g)].map((match) => match[0]);
    const visibleContent = items.filter((item) => recalled.block.includes(item.abstract));
    assert.ok(citedUris.length < items.length, "entries that do not fit must be omitted");
    assert.ok(citedUris.every((uri) => items.some((item) => item.uri === uri)), "never truncate a URI to make it fit");
    assert.ok(visibleContent.every((item) => citedUris.includes(item.uri)), "every included body retains its full source URI");
    assert.equal(recalled.contentCount, visibleContent.length);
    assert.equal(recalled.hintCount, citedUris.length - visibleContent.length);
  });
}
