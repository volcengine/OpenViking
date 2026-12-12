#!/usr/bin/env node
// Turn a capture-dsh-turn.mjs trace into the checked-in fixture format.
//
//   node normalize-dsh-turn.mjs <capture-dir>/turn-trace.jsonl
//
// Writes `dsh-0.3.0-rc.1-turn.json` beside this script, replacing the capture
// directory paths with a stable placeholder. Review the diff: a fixture change
// is a contract change, not a test detail.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tracePath = process.argv[2];
if (!tracePath) {
  process.stderr.write('usage: node normalize-dsh-turn.mjs <turn-trace.jsonl> [fixture.json]\n');
  process.exit(2);
}
const traceDir = path.dirname(path.resolve(tracePath));
const metaPath = path.join(traceDir, 'meta.json');
const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : {};
const lines = fs.readFileSync(tracePath, 'utf8').trim().split('\n').map(line => JSON.parse(line));

const PLACEHOLDER = '/tmp/ovsa-dsh-capture';
// `capture-dsh-turn.mjs` records the run's paths in `bindSpec` and the
// working-directory answer, not as top-level fields; accept both so a capture
// cannot silently leave its own temp paths in the checked-in fixture.
const roots = [...new Set([
  meta.dataDir, meta.workspace, meta.socketPath, meta.overlayPath,
  meta.bindSpec?.cwd, meta.bindSpec?.socketPath,
  meta.workingDirectoryResult?.cwd,
  ...(Array.isArray(meta.bindSpec?.skillDirs) ? meta.bindSpec.skillDirs : []),
  meta.bindSpec?.cwd ? path.dirname(meta.bindSpec.cwd) : null,
  meta.bindSpec?.socketPath ? path.dirname(meta.bindSpec.socketPath) : null,
].filter(value => typeof value === 'string' && value))];
const escaped = value => JSON.stringify(value).slice(1, -1);
let text = JSON.stringify(lines);
for (const root of roots.sort((left, right) => right.length - left.length)) {
  text = text.split(escaped(root)).join(escaped(PLACEHOLDER));
}
// The capture sets the worker's cwd from a Windows-shaped path on one frame;
// normalize the leftover separator without touching legitimate JSON strings.
text = text.replaceAll('\\\\', '/');
const frames = JSON.parse(text);

const hello = frames.find(entry => entry.dir === 'dsh->daemon' && entry.method === 'superagent/hello')?.frame?.result;
const turn = (method) => {
  const start = frames.findIndex(entry => entry.dir === 'daemon->dsh' && entry.method === method);
  if (start < 0) throw new Error(`the trace has no ${method} request`);
  const wait = frames.findIndex((entry, index) => index > start
    && entry.dir === 'dsh->daemon' && entry.method === 'session/wait');
  if (wait < 0) throw new Error(`the trace has no session/wait after ${method}`);
  return frames.slice(start, wait + 1);
};

const fixture = {
  dshVersion: meta.dshVersion || '0.3.0-rc.1',
  capturedAt: meta.startedAt || new Date().toISOString(),
  sourceRef: meta.source?.ref || process.env.OVSA_SOURCE_REF || '(unrecorded)',
  source: 'A real DSH process loaded the OVSA overlay; the model route was a local fake OpenAI-compatible SSE endpoint. Paths are normalized; every other frame field is as captured.',
  bridge: { id: hello?.bridge, version: hello?.version, methods: hello?.methods },
  turns: { prompt: turn('session/prompt'), steer: turn('session/steer') },
  frames,
};
const target = process.argv[3]
  ? path.resolve(process.argv[3])
  : path.join(here, 'dsh-0.3.0-rc.1-turn.json');
fs.writeFileSync(target, `${JSON.stringify(fixture, null, 2)}\n`);
process.stdout.write(`${target}: ${frames.length} frames, turns ${fixture.turns.prompt.length}/${fixture.turns.steer.length}\n`);
