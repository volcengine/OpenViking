// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The DSH packages this plugin calls that are not services of its context. They
// must be the running DSH's own copies, and SuperAgent installs none, so they
// are resolved from DSH's entry point: `dsh` runs the composed profile in its
// own process. This is the one place that knows how DSH is laid out on disk.

import fs from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

export interface DshModules {
  createUserMessage(options: { content: unknown[]; source: { kind: string } }): { id: string };
  scopeParentOf(agent: unknown): unknown;
  createMcpToolDefinition(ctx: unknown, options: object): object;
  skillFilesystem: unknown;
}

export async function loadDshModules(entry = process.argv[1]): Promise<DshModules> {
  // An npm global install runs `<prefix>/bin/dsh`, a symlink Node leaves in
  // argv: packages are found from where it points, not from beside it. The
  // SDK application's manifest is public and depends on what is used here.
  const fromDsh = createRequire(fs.realpathSync(entry));
  const fromSdk = createRequire(fromDsh.resolve('@deepseek-ai/dsh-sdk-app/package.json'));
  // import() reads a Windows drive letter as a URL scheme, so it gets a file: URL.
  const load = (name: string) => import(pathToFileURL(fromSdk.resolve(name)).href);
  const [llm, scope, mcp, skillFilesystem] = await Promise.all([
    '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-scope', '@deepseek-ai/dsh-mcp-client', '@deepseek-ai/dsh-skill-filesystem',
  ].map(load));
  return {
    createUserMessage: llm.createUserMessage,
    scopeParentOf: scope.scopeParentOf,
    createMcpToolDefinition: mcp.createMcpToolDefinition,
    skillFilesystem,
  };
}
