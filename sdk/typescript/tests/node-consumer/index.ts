// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import { OpenVikingClient } from "../../dist/index.js";

export const client = new OpenVikingClient({
  baseUrl: "https://example.com",
});

client.read("resources/example.md").then((text: string) => text);
client
  .read("resources/example.md", 0, -1, { field: "abstract" })
  .then((text: string) => text);
client
  .read("resources/example.md", 0, -1, {
    field: "abstract",
    withMeta: true,
  })
  .then((result) => result.meta.timestampVersion);
// @ts-expect-error only content and abstract are supported read fields.
client.read("resources/example.md", 0, -1, { field: "overview" });

// @ts-expect-error the server only accepts local or shared temporary uploads.
new OpenVikingClient({ baseUrl: "https://example.com", uploadMode: "proxy" });

client.addResource("https://example.com/raw.pdf", {
  args: { parse_mode: "no_split" },
});
// @ts-expect-error parse_mode is configured through args.
client.addResource("https://example.com/raw.pdf", { parseMode: "no_split" });

client.getSkill("demo", { targetUri: "viking://agent/skills" });
// @ts-expect-error getSkill accepts one concrete skill root, not multiple roots.
client.getSkill("demo", { targetUri: ["viking://agent/skills"] });

client.exportOVPack("viking://resources/docs", "./docs.ovpack");
client.importOVPack("./docs.ovpack", "viking://resources", {
  onConflict: "overwrite",
  vectorMode: "auto",
});
// @ts-expect-error OVPack conflict policies are restricted by the server.
client.restoreOVPack("./docs.ovpack", { onConflict: "replace" });
client.gitCommit({ message: "snapshot", branch: "main" });
