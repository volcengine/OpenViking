// Let the installed compiler follow type-only imports, re-exports and references.
// Work from the manifest, never from the set of files left by an earlier build.
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = join(root, 'dist');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const files = [
  ...new Set(
    Object.values(manifest.exports).flatMap((entry) =>
      entry.types ? [resolve(root, entry.types)] : [],
    ),
  ),
];
// Watch builds keep dist available to the docs server. After a production
// build, discard obsolete entry bundles without touching shared chunks.
for (const path of readdirSync(dist, { recursive: true })) {
  const name = path.replaceAll('\\', '/');
  const entry = name.match(
    /^(components|modules)\/([^/]+)(\.js|\/style\.(?:js|css))$/,
  );
  if (!entry || entry[2] === 'style') continue;
  const suffix = entry[3] === '.js' ? '' : '/style.css';
  if (!(`./${entry[1]}/${entry[2]}${suffix}` in manifest.exports)) {
    rmSync(join(dist, path));
  }
}
const temp = mkdtempSync(join(tmpdir(), 'openviking-types-'));
try {
  const project = join(temp, 'tsconfig.json');
  writeFileSync(
    project,
    JSON.stringify({
      files,
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        types: [],
        noEmit: true,
      },
    }),
  );
  const tsc = fileURLToPath(
    new URL('./bin/tsc', import.meta.resolve('typescript/package.json')),
  );
  const output = execFileSync(
    process.execPath,
    [tsc, '-p', project, '--listFilesOnly'],
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  const graph = new Set(
    output
      .trim()
      .split(/\r?\n/)
      .map((path) => resolve(root, path)),
  );
  for (const file of files) {
    if (!graph.has(file))
      throw new Error('Missing declaration for public entry ' + file);
  }
  for (const path of readdirSync(dist, { recursive: true })) {
    if (!path.endsWith('.d.ts') || /^docs[\\/]/.test(path)) continue;
    const file = join(dist, path);
    if (!graph.has(file)) rmSync(file);
    else if (readFileSync(file, 'utf8').includes('@openviking/agentic-ui'))
      throw new Error('Public types depend on a private package in ' + path);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
