#!/usr/bin/env node
// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Run on the credential side of an operator-provisioned OS/transport boundary.
// The launcher should deliver JSON argv on stdin to the fixed --stdio command.
import fs from 'node:fs';
import path from 'node:path';
import { bundledDwsCli } from '../packages/daemon/src/dws-cli-bin.mjs';
import { ProcessRegistry } from '../packages/daemon/src/process-utils.mjs';

// These leaf paths and flags were checked against DWS 1.0.70 compact Schema.
// A narrow allowlist keeps mutating, identity, local file and transport flags
// outside this entry point even if a future schema changes its classification.
const reads = new Map([
  ['doc search', ['query', 'limit', 'cursor']],
  ['doc info', ['node']],
  ['wiki space list', ['limit', 'cursor', 'type']],
  ['wiki node list', ['workspace', 'folder', 'limit', 'cursor']],
  ['calendar event list', ['calendar-id', 'start', 'end', 'limit', 'cursor']],
  ['todo task list', ['page', 'size', 'status']],
  ['todo task get', ['task-id']],
]);

function readArgs(argv) {
  if (!Array.isArray(argv) || argv.some(arg => typeof arg !== 'string')) throw new Error('Expected a JSON array of CLI arguments');
  if (argv.length === 1 && argv[0] === '--version') return argv;
  if (argv[0] === 'schema') {
    if (argv.length === 4 && argv[1] === '--cli-path' && reads.has(argv[2]) && argv[3] === '--compact') {
      return [...argv, '--format=json'];
    }
    throw new Error(`Use schema --cli-path "<command>" --compact. Available commands: ${[...reads.keys()].join(', ')}`);
  }
  const command = [...reads.keys()].find(name => {
    const words = name.split(' ');
    return words.every((word, index) => word === argv[index]);
  });
  if (!command) throw new Error('Command is outside the SuperAgent DWS read-only scope');
  const words = command.split(' ');
  const accepted = reads.get(command);
  const result = [...words];
  for (let index = words.length; index < argv.length; index++) {
    const match = /^--([a-z][a-z-]*)(?:=(.*))?$/s.exec(argv[index]);
    if (!match || !accepted.includes(match[1])) throw new Error('Flag is outside the SuperAgent DWS read-only scope');
    const value = match[2] ?? argv[++index];
    if (!value || value.startsWith('--') || value.startsWith('@') || value.includes('\0')) {
      throw new Error(`Expected a literal value for --${match[1]}`);
    }
    result.push(`--${match[1]}=${value}`);
  }
  return result;
}

function readRequest() {
  const input = Buffer.alloc(16_385);
  let size = 0;
  while (size < input.length) {
    const read = fs.readSync(0, input, size, input.length - size);
    if (!read) return JSON.parse(input.toString('utf8', 0, size));
    size += read;
  }
  throw new Error('DWS request exceeds 16 KiB');
}

function jsonOutput(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function fail(code, message, exit = 2) {
  process.stdout.write(`${JSON.stringify({ error: { code, message } })}\n`);
  process.exitCode = exit;
}

try {
  const args = process.argv.slice(2);
  const request = args.length === 1 && args[0] === '--stdio'
    ? readRequest() : args;
  const cliArgs = readArgs(request);
  const { DWS_CONFIG_DIR: configDir, OV_SUPERAGENT_DWS_READ_PROFILE: profile } = process.env;
  if (!configDir || !path.isAbsolute(configDir) || !/^[^:\s,]+:[^:\s,]+$/.test(profile ?? '')) {
    throw new Error('The credential-side launcher needs an absolute DWS_CONFIG_DIR and a fixed corpId:userId profile');
  }
  const env = { ...process.env, DWS_NO_UPDATE_CHECK: '1', DWS_AUDIT: '1',
    DWS_AUDIT_DIR: path.join(configDir, 'audit') };
  const local = cliArgs[0] === 'schema' || cliArgs[0] === '--version';
  const call = local ? cliArgs : ['--profile', profile, ...cliArgs, '--format=json', '--timeout=20'];
  const result = await new ProcessRegistry().run(process.env.DWS_CLI_BIN || bundledDwsCli(), call,
    { env, timeoutMs: 25_000, stdoutLimit: 2_000_000 });
  if (result.timedOut) fail('dws_timeout', 'DWS command reached its execution deadline', 124);
  else if (local && cliArgs[0] === '--version' && result.code === 0) process.stdout.write(result.stdout);
  else {
    const output = jsonOutput(result.stdout);
    // DWS can prefix stderr errors with a warning before emitting JSON.
    const errorOffset = result.stderr.search(/^\{/m);
    const failure = result.code && errorOffset >= 0 ? jsonOutput(result.stderr.slice(errorOffset)) : null;
    if (output || failure?.error) {
      process.stdout.write(`${JSON.stringify(output || failure)}\n`);
      process.exitCode = result.code ?? 1;
    } else {
      fail('dws_invalid_output', `DWS returned non-JSON output (exit ${result.code ?? 'unknown'})`, result.code || 1);
    }
  }
} catch (error) {
  fail('dws_readonly_request', error.code ? 'The DWS executable could not be started' : error.message);
}
