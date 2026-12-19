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
  contextRequestTimeoutMs,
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

test("under actor scope, recall probes the legacy peer and merges unique entries into one block", async () => {
  const calls = [];
  const fetchJSON = async (path, init, options) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ path, peer: options?.actorPeerId || "", body });
    if (path.startsWith("/api/v1/fs/stat?")) {
      return { ok: true, status: 200, result: { isDir: true } };
    }
    return {
      ok: true,
      result: {
        rendered: `<memory uri="viking://${options?.actorPeerId}/a.md">from ${options?.actorPeerId}</memory>`,
        entries: [{ uri: `viking://${options?.actorPeerId}/a.md` }],
        stats: {},
      },
    };
  };

  const block = await buildRecallBlock(fetchJSON, { recallPeerScope: "actor" }, "hello", {
    actorPeerId: "github.com-o-r",
    legacyPeerId: "-Users-x-src-r",
    sessionId: "ses-actor-1",
    excludeUris: ["viking://~/memories/pinned.md"],
  });

  assert.deepEqual(calls.map((c) => [c.path.split("?")[0], c.peer]), [
    ["/api/v1/search/search", "github.com-o-r"],
    ["/api/v1/fs/stat", "-Users-x-src-r"],
    ["/api/v1/search/search", "-Users-x-src-r"],
  ]);
  assert.equal(calls[0].body.session_id, "ses-actor-1");
  assert.equal(calls[2].body.session_id, undefined);
  assert.equal(calls[2].body.dedup_turns, undefined);
  assert.equal(calls[2].body.query_expansion, undefined);
  assert.deepEqual(calls[2].body.exclude_uris, [
    "viking://~/memories/pinned.md",
    "viking://~/memories",
    "viking://~/resources",
    "viking://~/skills",
    "viking://resources",
    "viking://agent/skills",
    "viking://github.com-o-r/a.md",
  ]);
  assert.equal(block.match(/<openviking-context>/g).length, 1);
  assert.match(block, /from github\.com-o-r/);
  assert.match(block, /from -Users-x-src-r/);
});

test("under actor scope, caller excludeUris keep priority at the 200-entry cap and body links do not suppress legacy entries", async () => {
  const callerExcludes = Array.from({ length: 200 }, (_, i) => `viking://~/memories/blocked-${i}.md`);
  const linkedLegacy = "viking://user/default/peers/-Users-x-src-r/memories/linked.md";
  const bodies = [];
  const fetchJSON = async (path, init, options) => {
    if (path.startsWith("/api/v1/fs/stat?")) return { ok: true, status: 200, result: { isDir: true } };
    const body = JSON.parse(init.body);
    bodies.push({ peer: options?.actorPeerId, excludeUris: body.exclude_uris });
    if (options?.actorPeerId === "github.com-o-r") {
      return {
        ok: true,
        result: {
          rendered: `<memory uri="viking://github.com-o-r/main.md">see ${linkedLegacy}</memory>`,
          entries: [{ uri: "viking://github.com-o-r/main.md" }],
          stats: {},
        },
      };
    }
    const leakedShared = "viking://user/default/memories/leaked-when-cap-full.md";
    return {
      ok: true,
      result: {
        rendered: [
          `<memory uri="${leakedShared}">should be dropped</memory>`,
          `<memory uri="${linkedLegacy}">UNIQUE_LINKED_LEGACY</memory>`,
        ].join("\n"),
        entries: [{ uri: leakedShared }, { uri: linkedLegacy }],
        stats: {},
      },
    };
  };

  const block = await buildRecallBlock(fetchJSON, { recallPeerScope: "actor" }, "hello", {
    actorPeerId: "github.com-o-r",
    legacyPeerId: "-Users-x-src-r",
    excludeUris: callerExcludes,
  });

  assert.equal(bodies[1].excludeUris.length, 200);
  assert.equal(bodies[1].excludeUris[199], "viking://~/memories/blocked-199.md");
  assert.ok(!bodies[1].excludeUris.includes(linkedLegacy));
  assert.match(block, /UNIQUE_LINKED_LEGACY/);
  assert.doesNotMatch(block, /should be dropped/);

  for (const mode of ["mixed", "dup", "unique"]) {
    const leaked = "viking://user/default/memories/shared-digest.md";
    const digestBlock = await buildRecallBlock(async (path, _init, options) => {
      if (path.startsWith("/api/v1/fs/stat?")) return { ok: true, status: 200, result: { isDir: true } };
      if (options?.actorPeerId === "github.com-o-r") {
        return { ok: true, result: { rendered: '<memory uri="viking://github.com-o-r/p.md">P</memory>', entries: [{ uri: "viking://github.com-o-r/p.md" }], stats: {} } };
      }
      if (mode === "dup") {
        return { ok: true, result: { rendered: `<memory uri="${leaked}">SHARED_XML</memory>`, digest: `- SHARED_DIGEST ${leaked}`, entries: [{ uri: leaked }], stats: { rewrite: "ok" } } };
      }
      if (mode === "unique") {
        return { ok: true, result: { rendered: `<memory uri="${linkedLegacy}">RAW_UNIQUE</memory>`, digest: `- UNIQUE_DIGEST ${linkedLegacy}`, entries: [{ uri: linkedLegacy }], stats: { rewrite: "ok" } } };
      }
      return {
        ok: true,
        result: {
          rendered: `<memory uri="${leaked}">SHARED_XML</memory>\n<memory uri="${linkedLegacy}">code\n\n\nUNIQUE_XML</memory>`,
          digest: `- SHARED_DIGEST ${leaked}\n- UNIQUE_DIGEST ${linkedLegacy}`,
          entries: [{ uri: leaked }, { uri: linkedLegacy }],
          stats: { rewrite: "ok" },
        },
      };
    }, { recallPeerScope: "actor", recallRewrite: "server" }, "hello", {
      actorPeerId: "github.com-o-r",
      legacyPeerId: "-Users-x-src-r",
      excludeUris: callerExcludes,
    });

    assert.doesNotMatch(digestBlock, /SHARED_DIGEST|SHARED_XML/);
    if (mode === "mixed") assert.match(digestBlock, /code\n\n\nUNIQUE_XML/);
    if (mode === "unique") {
      assert.match(digestBlock, /UNIQUE_DIGEST/);
      assert.doesNotMatch(digestBlock, /RAW_UNIQUE/);
    }
  }
});

test("under actor scope, a missing or forbidden legacy peer directory skips the second search", async () => {
  for (const status of [404, 403]) {
    const calls = [];
    const fetchJSON = async (path, _init, options) => {
      calls.push([path.split("?")[0], options?.actorPeerId || ""]);
      if (path.startsWith("/api/v1/fs/stat?")) return { ok: false, status };
      return {
        ok: true,
        result: {
          rendered: '<memory uri="viking://user/default/memories/style.md">concise</memory>',
          entries: [{ uri: "viking://user/default/memories/style.md" }],
          stats: {},
        },
      };
    };

    const first = await buildRecallBlock(fetchJSON, { recallPeerScope: "actor" }, "hello", {
      actorPeerId: "github.com-o-r",
      legacyPeerId: "-Users-x-src-r",
    });
    await buildRecallBlock(fetchJSON, { recallPeerScope: "actor" }, "hello again", {
      actorPeerId: "github.com-o-r",
      legacyPeerId: "-Users-x-src-r",
    });

    assert.equal(first.match(/<openviking-context>/g).length, 1);
    assert.deepEqual(
      calls,
      status === 404
        ? [
          ["/api/v1/search/search", "github.com-o-r"],
          ["/api/v1/fs/stat", "-Users-x-src-r"],
          ["/api/v1/search/search", "github.com-o-r"],
        ]
        : [
          ["/api/v1/search/search", "github.com-o-r"],
          ["/api/v1/fs/stat", "-Users-x-src-r"],
          ["/api/v1/search/search", "github.com-o-r"],
          ["/api/v1/fs/stat", "-Users-x-src-r"],
        ],
    );
  }
});

test("legacy fallback deduplication preserves sibling entries after self-closing tags and drops empty wrappers", async () => {
  const shared = "viking://user/default/memories/shared.md";
  const unique = "viking://user/default/peers/-Users-x-src-r/memories/unique.md";
  let legacyAllDuplicate = false;
  const events = [];

  const fetchJSON = async (path, _init, options) => {
    if (path.startsWith("/api/v1/fs/stat?")) return { ok: true, status: 200, result: { isDir: true } };
    if (path === "/api/v1/search/search") return { ok: false, status: 404 };
    assert.equal(path, "/api/v1/search/recall");
    if (options?.actorPeerId === "github.com-o-r") {
      return {
        ok: true,
        result: {
          rendered: `<memory uri="${shared}" type="entities" score="0.91" detail="overview">\nshared body\n</memory>`,
          entries: [{ uri: shared }],
        },
      };
    }
    return {
      ok: true,
      result: {
        rendered: legacyAllDuplicate
          ? `<memory uri="${shared}" type="entities" score="0.91" detail="uri" />`
          : [
            `<memory uri="${shared}" type="entities" score="0.91" detail="uri" />`,
            `<memory uri="${unique}" type="entities" score="0.88" detail="overview">\n- [memory 90%] ${shared}\n- [memory 90%] UNIQUE_NESTED_LIST_LINE\n</memory>`,
          ].join("\n"),
        entries: legacyAllDuplicate ? [{ uri: shared }] : [{ uri: shared }, { uri: unique }],
      },
    };
  };

  const mixed = await buildRecallBlockDetailed(fetchJSON, { recallPeerScope: "actor" }, "hello", {
    actorPeerId: "github.com-o-r",
    legacyPeerId: "-Users-x-src-r",
    log: (stage) => events.push(stage),
  });
  assert.equal(mixed.block.match(/<openviking-context>/g).length, 1);
  assert.match(mixed.block, /UNIQUE_NESTED_LIST_LINE/);
  assert.ok(events.includes("recall_legacy_peer_hit"));

  events.length = 0;
  legacyAllDuplicate = true;
  let compressorCalls = 0;
  const duplicateOnly = await buildRecallBlockDetailed(fetchJSON, {
    recallPeerScope: "actor",
    recallRewrite: "client",
    recallCompressMinInputChars: 0,
  }, "hello", {
    actorPeerId: "github.com-o-r",
    legacyPeerId: "-Users-x-src-r",
    digestCachePath: await tempPath("legacy-dup-digest.json"),
    localCompressorAvailable: true,
    runCompressor: async () => { compressorCalls += 1; return `- compressed ${shared}`; },
    log: (stage) => events.push(stage),
  });
  assert.equal(compressorCalls, 1, "all-duplicate legacy fallback skips a second local compressor run");
  assert.equal(duplicateOnly.block.match(/<openviking-context>/g).length, 1);
  assert.equal(duplicateOnly.block.match(/shared\.md/g).length, 1);
  assert.ok(!events.includes("recall_legacy_peer_hit"));

  const shortSinglePeer = await buildRecallBlock(async () => ({
    ok: true,
    result: {
      rendered: '<memory uri="viking://user/default/memories/short.md">REAL_SHORT_BODY</memory>',
      entries: [{ uri: "viking://user/default/memories/short.md", category: "entities", score: 0.9 }],
    },
  }), { recallRewrite: "client" }, "short input", {
    localCompressorAvailable: true,
    runCompressor: async () => "- should not run below min chars",
  });
  assert.match(shortSinglePeer, /REAL_SHORT_BODY/);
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
  const recalled = await buildRecallBlockDetailed(async (path) => {
    if (path === "/api/v1/search/search") return { ok: false, status: 404 };
    assert.equal(path, "/api/v1/search/recall");
    return { ok: true, result: {
      rendered: `LEGACY_FULL_CONTENT ${uri}`,
      entries: [{ uri, type: "preferences", mode: "summary", summary: "Vim" }],
    } };
  }, { recallRewrite: "client", recallCompressMinInputChars: 0 }, "preferred editor", {
    digestCachePath: await tempPath("digest.json"),
    localCompressorAvailable: true,
    runCompressor: async (prompt) => { prompts.push(prompt); return `- Choose Vim ${uri}`; },
  });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /LEGACY_FULL_CONTENT/);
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
