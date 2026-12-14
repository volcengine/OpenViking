import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { memoryOpenVikingConfigSchema, RETIRED_CONFIG_KEYS, toFlowConfig } from "../../config.js";

const parse = memoryOpenVikingConfigSchema.parse;

describe("OpenClaw configuration migration", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("defaults to sender memory and native OpenClaw history", () => {
    vi.stubEnv("OPENVIKING_RECALL_TRACK_USAGE", "");
    const cfg = parse({});
    expect(cfg).toMatchObject({ mode: "remote", contextManagementMode: "native", peer_role: "sender",
      recallLimit: 6, recallScoreThreshold: 0.15, autoCapture: true, autoRecall: true, recallTrackUsage: false,
      captureMode: "semantic", captureMaxLength: 24000, recallTokenBudget: 2000 });
    expect(cfg.notices).toContainEqual(expect.stringContaining('peer_role now defaults to "sender"'));
    expect(parse(undefined)).toEqual(cfg);
    expect(parse(null)).toEqual(cfg);
    expect(toFlowConfig(parse({ recallTrackUsage: true })).recallTrackUsage).toBe(true);
    for (const value of ["false", "true"]) {
      vi.stubEnv("OPENVIKING_RECALL_TRACK_USAGE", value);
      expect(parse({ recallTrackUsage: value === "false" }).recallTrackUsage).toBe(value === "true");
    }
  });

  it("accepts the retired managed mode and explains native compaction", () => {
    expect(parse({ contextManagementMode: "openviking" })).toMatchObject({ contextManagementMode: "native",
      notices: expect.arrayContaining([expect.stringContaining("OpenClaw's own compaction")]) });
    expect(() => parse({ contextManagementMode: "other" })).toThrow("contextManagementMode");
  });

  it.each(RETIRED_CONFIG_KEYS)("accepts retired %s with a migration notice and no runtime field", (key) => {
    const manifest = JSON.parse(readFileSync(new URL("../../openclaw.plugin.json", import.meta.url), "utf8"));
    const schema = manifest.configSchema.properties[key];
    const value = schema.enum?.[0] ?? (schema.type === "boolean" ? true : schema.type === "number"
      ? schema.minimum ?? 1 : schema.type === "array" ? ["legacy"] : schema.type === "object" ? {} : "legacy");
    const cfg = parse({ [key]: value });
    expect(cfg.notices).toContainEqual(expect.stringContaining(`${key} is retired and ignored`));
    expect(cfg).not.toHaveProperty(key);
    expect(toFlowConfig(cfg)).not.toHaveProperty(key);
    expect(manifest.configSchema.properties).toHaveProperty(key);
  });

  it("points retired tool filters to host policy", () => {
    expect(parse({ enabledTools: ["memory"] }).notices.join(" ")).toContain("mcp.servers.openviking.toolFilter");
  });

  it("keeps explicit peer roles and legacy person, and rejects invalid roles", () => {
    for (const role of ["none", "sender", "assistant"]) expect(parse({ peer_role: role }).peer_role).toBe(role);
    expect(parse({ peer_role: "person" }).peer_role).toBe("sender");
    expect(parse({ peer_role: "none" }).notices).toEqual([]);
    expect(parse({ peer_role: "assistant" }).notices.join(" ")).toContain("MCP tools have no agent identity");
    expect(() => parse({ peer_role: "agent" })).toThrow("peer_role must be");
    expect(parse({ peer_prefix: "default" }).peer_prefix).toBe("");
    expect(parse({ peer_prefix: " custom " }).peer_prefix).toBe("custom");
  });

  it("validates active fields and clamps numeric settings", () => {
    expect(() => parse({ foo: 1 })).toThrow("unknown keys");
    expect(() => parse({ captureMode: "fast" })).toThrow("captureMode");
    expect(() => parse({ headers: { token: 123 } })).toThrow("headers.token must be a string");
    expect(parse({ timeoutMs: 100, autoRecallTimeoutMs: 100, recallLimit: 0, recallScoreThreshold: -1,
      captureMaxLength: 10, recallMaxContentChars: 1 })).toMatchObject({ timeoutMs: 1000,
      autoRecallTimeoutMs: 1000, recallLimit: 1, recallScoreThreshold: 0, captureMaxLength: 200, recallMaxContentChars: 50 });
    expect(parse({ autoRecallTimeoutMs: 999999, recallScoreThreshold: 2, captureMaxLength: 999999,
      recallMaxContentChars: 99999 })).toMatchObject({ autoRecallTimeoutMs: 300000, recallScoreThreshold: 1,
      captureMaxLength: 200000, recallMaxContentChars: 10000 });
    expect(parse({ baseUrl: "http://server:1933///" }).baseUrl).toBe("http://server:1933");
  });

  it("maps only active OpenClaw settings into the shared flow", () => {
    vi.stubEnv("OPENVIKING_RECALL_LIMIT", "45");
    vi.stubEnv("OPENVIKING_RECALL_PEER_SCOPE", "all");
    const parsed = parse({ baseUrl: "http://server:1933", apiKey: "test-key", accountId: "account", userId: "user",
      headers: { token: "custom" }, recallLimit: 7, autoRecallTimeoutMs: 28000, recallTokenBudget: 3500,
      commitTokenThreshold: 140000, bypassSessionPatterns: ["agent:*:cron:**"], peer_role: "none" });
    const cfg = toFlowConfig(parsed, "/tmp/openclaw-config-test");
    expect(cfg).toMatchObject({ enabled: true, configured: true, account: "account", user: "user",
      sendIdentityHeaders: true, extraHeaders: { token: "custom" }, recallLimit: 7, recallTimeoutMs: 28000,
      recallPeerScope: "actor", recallTokenBudget: 3500, commitTokenThreshold: 140000,
      captureAssistantTurns: true, captureToolResults: true, sessionHistoryPointer: true,
      hookStateDir: "/tmp/openclaw-config-test/openviking/hook-state",
      pendingDir: "/tmp/openclaw-config-test/openviking/pending", stateDir: "/tmp/openclaw-config-test/openviking/state" });
    expect(cfg.userAgent).toMatch(/^openviking-memory-openclaw\//);
    expect(cfg).not.toHaveProperty("notices");
    expect(toFlowConfig(parse({ apiKey: "user-key" })).sendIdentityHeaders).toBe(false);
  });

  it("uses OpenClaw's state directory override for all durable state", () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", "/tmp/openclaw-isolated");
    expect(toFlowConfig(parse({})).pendingDir).toBe("/tmp/openclaw-isolated/openviking/pending");
  });
});

describe("memoryOpenVikingConfigSchema.parse() — apiKey SecretRef (#3522)", () => {
  const originalEnv = { ...process.env };
  let tmpDir: string | undefined;

  afterEach(async () => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
    if (tmpDir) {
      await import("node:fs/promises").then((fs) =>
        fs.rm(tmpDir, { recursive: true, force: true }).catch(() => void 0),
      );
    }
  });

  it("plain string + ${ENV_VAR} interpolation still works (backward compat)", () => {
    process.env.OV_KEY = "plain-old-key";
    const cfg = memoryOpenVikingConfigSchema.parse({ apiKey: "${OV_KEY}" });
    expect(cfg.apiKey).toBe("plain-old-key");
  });

  it("SecretRef env source reads the named env var", () => {
    process.env.MY_OV_KEY = "from-env-secret";
    const cfg = memoryOpenVikingConfigSchema.parse({
      apiKey: { source: "env", id: "MY_OV_KEY" },
    });
    expect(cfg.apiKey).toBe("from-env-secret");
  });

  it("SecretRef env source errors when the variable is missing instead of silently empty", () => {
    expect(() =>
      memoryOpenVikingConfigSchema.parse({
        apiKey: { source: "env", id: "UNDEFINED_VAR_XYZ" },
      }),
    ).toThrow(/UNDEFINED_VAR_XYZ.*not set or empty/);
  });

  it("SecretRef file source reads the file, expands ~, and trims whitespace", async () => {
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const path = await import("node:path");
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ov-secret-"));
    const keyPath = path.join(tmpDir, "ov.key");
    await fs.writeFile(keyPath, "  the-file-secret\n\n");

    const cfg = memoryOpenVikingConfigSchema.parse({ apiKey: { source: "file", id: keyPath } });
    expect(cfg.apiKey).toBe("the-file-secret");
  });

  it("SecretRef file source surfaces a readable error when the file is missing", () => {
    expect(() =>
      memoryOpenVikingConfigSchema.parse({
        apiKey: { source: "file", id: "/no/such/path/openviking-3522.key" },
      }),
    ).toThrow(/file source.*no\/such\/path/);
  });

  it("SecretRef exec source is rejected with a not-supported error", () => {
    expect(() =>
      memoryOpenVikingConfigSchema.parse({
        apiKey: { source: "exec", provider: "my-vault", id: "secret/openviking/apiKey" },
      }),
    ).toThrow(/exec source is not supported in the packaged plugin/);
  });

  it("SecretRef validates required fields (unknown source, missing id)", () => {
    expect(() =>
      memoryOpenVikingConfigSchema.parse({
        apiKey: { source: "magic", id: "x" } as unknown as import("../../config.js").OpenVikingSecretRef,
      }),
    ).toThrow(/unknown source.*magic/);
    expect(() =>
      memoryOpenVikingConfigSchema.parse({
        apiKey: { source: "env" } as unknown as import("../../config.js").OpenVikingSecretRef,
      }),
    ).toThrow(/SecretRef requires a non-empty string "id"/);
  });

  it("falls back to OPENVIKING_API_KEY env var only when apiKey key is absent", () => {
    process.env.OPENVIKING_API_KEY = "fallback-key";
    // Explicitly present but empty string → still used as-is, NOT replaced by env fallback.
    const cfg1 = memoryOpenVikingConfigSchema.parse({ apiKey: "" });
    expect(cfg1.apiKey).toBe("");
    // Completely missing → env fallback kicks in.
    const cfg2 = memoryOpenVikingConfigSchema.parse({});
    expect(cfg2.apiKey).toBe("fallback-key");
  });
});

describe("cloud compression configuration", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("accepts server configuration and environment override", () => {
    vi.stubEnv('OPENVIKING_RECALL_COMPRESS', undefined);
    expect(memoryOpenVikingConfigSchema.parse({ recallCompress: 'server' }).recallCompress).toBe('server');
    vi.stubEnv('OPENVIKING_RECALL_COMPRESS', 'auto');
    expect(memoryOpenVikingConfigSchema.parse({ recallCompress: 'server' }).recallCompress).toBe('auto');
  });
});
