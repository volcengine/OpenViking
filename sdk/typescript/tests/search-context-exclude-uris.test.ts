// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";
import { OpenVikingClient } from "../src/index.js";

const ok = (result: unknown) =>
  new Response(JSON.stringify({ status: "ok", result }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

describe("OpenVikingClient searchContext", () => {
  it("normalizes short URIs in excludeUris", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(ok({ entries: [], rendered: "", stats: {} }));
    const client = new OpenVikingClient({
      baseUrl: "https://example.com",
      fetch: fetcher,
    });

    await client.searchContext("hello", {
      excludeUris: [
        "resources/excluded.md",
        "/user/alice/memories/old.md",
        "viking://resources/kept.md",
        "~/memories/x.md",
        "",
      ],
    });

    const [, init] = fetcher.mock.calls[0]!;
    expect(JSON.parse(String(init?.body))).toMatchObject({
      mode: "context",
      exclude_uris: [
        "viking://resources/excluded.md",
        "viking://user/alice/memories/old.md",
        "viking://resources/kept.md",
        "viking://~/memories/x.md",
        "",
      ],
    });
  });

  it("omits excludeUris when unset and preserves an explicit empty list", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async () =>
        ok({ entries: [], rendered: "", stats: {} }),
      );
    const client = new OpenVikingClient({
      baseUrl: "https://example.com",
      fetch: fetcher,
    });

    await client.searchContext("hello");
    await client.searchContext("hello", { excludeUris: [] });

    const bodies = fetcher.mock.calls.map(([, init]) =>
      JSON.parse(String(init?.body)),
    );
    expect(bodies[0]).not.toHaveProperty("exclude_uris");
    expect(bodies[1].exclude_uris).toEqual([]);
  });
});
