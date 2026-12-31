// Build the embedded STEP Rust/WASM Web Worker into the tracked prebuilt
// directory so downstream hosts (web-studio, commercial web, Electron) consume
// it transparently through agentic-ui without requiring a Rust toolchain.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildModelWorker } from './buildModelWorker.mjs';

const root = fileURLToPath(new URL('../step/', import.meta.url));
const target = path.join(root, 'target');
const prebuilt = path.join(root, 'prebuilt');
const output = path.join(prebuilt, 'ov-cad.js');
mkdirSync(prebuilt, { recursive: true });
rmSync(output, { force: true });
execFileSync(
  'cargo',
  [
    'rustc',
    '--locked',
    '--release',
    '--lib',
    '--jobs',
    '2',
    '--target-dir',
    target,
    '--target',
    'wasm32-unknown-unknown',
    '--',
    '-C',
    'link-arg=--max-memory=201326592',
  ],
  { cwd: root, stdio: 'inherit' },
);
const bytes = readFileSync(
  path.join(target, 'wasm32-unknown-unknown/release/ov_step_preview.wasm'),
);
const module = new WebAssembly.Module(bytes);
if (WebAssembly.Module.imports(module).length)
  throw new Error('Unexpected STEP host imports');
const digest = createHash('sha256').update(bytes).digest('hex');
await buildModelWorker(prebuilt, {
  entry: 'worker/step.ts',
  name: 'ov-cad',
  define: {
    __STEP_BINARY__: JSON.stringify(bytes.toString('base64')),
    __STEP_DIGEST__: JSON.stringify(digest),
  },
});
writeFileSync(
  path.join(prebuilt, 'manifest.json'),
  JSON.stringify(
    {
      abi: 2,
      wasmSha256: digest,
      wasmBytes: bytes.length,
      workerSha256: createHash('sha256')
        .update(readFileSync(output))
        .digest('hex'),
    },
    null,
    2,
  ) + '\n',
);
