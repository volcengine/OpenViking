#!/usr/bin/env node
// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// A Compile executor for OpenViking that runs each task with a coding-agent
// CLI (Claude Code or Codex). Point OpenViking's compile_api.base_url at it.
//
//   node packages/daemon/src/compile-runtime/main.mjs --ov-url http://127.0.0.1:1933 [--port 8790]
//
// Options (each also as an environment variable):
//   --ov-url           OV_COMPILE_RUNTIME_OV_URL      OpenViking the agent reads and writes (required)
//   --host, --port     OV_COMPILE_RUNTIME_HOST/PORT   listen address (127.0.0.1:8790)
//   --runtime          OV_COMPILE_RUNTIME_RUNTIME     claude | codex (claude); a task may pick with args.runtime
//   --model, --effort  OV_COMPILE_RUNTIME_MODEL/EFFORT  the CLI's default when omitted
//   --data-dir         OV_COMPILE_RUNTIME_DATA_DIR    task records and work directories
//   --max-concurrent   OV_COMPILE_RUNTIME_MAX_CONCURRENT  CLIs running at once (2)
//   --max-run-minutes  OV_COMPILE_RUNTIME_MAX_RUN_MINUTES  per task (120)
//   --ov-bin, --claude-bin, --codex-bin                 executables (found on PATH)
//   OV_COMPILE_RUNTIME_GATEWAY_TOKEN                   require this X-Gateway-Token (compile_api.gateway_token)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createLogger } from '../logger.mjs';
import { createCompileRuntimeServer } from './http.mjs';
import { COMPILE_RUNTIMES, SKILL_LIMITS } from './run.mjs';
import { CompileRuntimeService } from './service.mjs';

const OPTIONS = {
  'ov-url': 'OV_URL', host: 'HOST', port: 'PORT', runtime: 'RUNTIME', model: 'MODEL', effort: 'EFFORT',
  'data-dir': 'DATA_DIR', 'max-concurrent': 'MAX_CONCURRENT', 'max-run-minutes': 'MAX_RUN_MINUTES',
  'ov-bin': 'OV_BIN', 'claude-bin': 'CLAUDE_BIN', 'codex-bin': 'CODEX_BIN',
};

export function compileRuntimeSettings(argv = process.argv.slice(2), env = process.env) {
  const { values } = parseArgs({ args: argv, options: Object.fromEntries(Object.keys(OPTIONS).map((name) => [name, { type: 'string' }])) });
  const pick = (name) => values[name] ?? env[`OV_COMPILE_RUNTIME_${OPTIONS[name]}`] ?? null;
  const number = (name, fallback) => {
    const value = Number(pick(name) ?? fallback);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} must be a positive number`);
    return value;
  };
  const ovUrl = pick('ov-url');
  if (!ovUrl) throw new Error('--ov-url (or OV_COMPILE_RUNTIME_OV_URL) is required');
  const runtime = pick('runtime') ?? 'claude';
  if (!COMPILE_RUNTIMES[runtime]) throw new Error(`--runtime must be one of ${Object.keys(COMPILE_RUNTIMES).join(', ')}`);
  return {
    ovUrl: ovUrl.replace(/\/+$/, ''),
    host: pick('host') ?? '127.0.0.1',
    port: number('port', 8790),
    runtime,
    model: pick('model'),
    effort: pick('effort'),
    dataDir: path.resolve(pick('data-dir') ?? path.join(os.homedir(), '.ov-superagent', 'compile-runtime')),
    maxConcurrent: number('max-concurrent', 2),
    maxAccepted: 40,
    maxRunMs: number('max-run-minutes', 120) * 60_000,
    ovBin: pick('ov-bin') ?? 'ov',
    claudeBin: pick('claude-bin') ?? 'claude',
    codexBin: pick('codex-bin') ?? 'codex',
    gatewayToken: env.OV_COMPILE_RUNTIME_GATEWAY_TOKEN ?? '',
    skillLimits: SKILL_LIMITS,
  };
}

async function main() {
  const settings = compileRuntimeSettings();
  const logger = createLogger(process.env.LOG_LEVEL || 'info', { service: 'compile-runtime' });
  const service = new CompileRuntimeService({ settings, logger });
  const server = createCompileRuntimeServer({ service, gatewayToken: settings.gatewayToken, logger });
  server.listen(settings.port, settings.host, () => {
    logger.info('compile_runtime_listening', { host: settings.host, port: settings.port, runtime: settings.runtime, ov: settings.ovUrl });
  });
  const shutdown = async () => {
    server.close();
    await service.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(`compile-runtime: ${error.message}\n`);
    process.exit(2);
  });
}
