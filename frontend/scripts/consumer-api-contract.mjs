import { readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(
  await readFile(join(root, 'packages/react/package.json'), 'utf8'),
);
const exports = new Set(Object.keys(manifest.exports));
const roots = ['docs/docs'].filter((path) => existsSync(join(root, path)));
const files = [];
async function walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (['node_modules', 'dist', 'output', 'doc_build'].includes(entry.name))
      continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await walk(path);
    else if (
      /\.(?:[cm]?[jt]sx?)$/.test(entry.name) ||
      /\.mdx?$/.test(entry.name)
    ) {
      if (!entry.name.toLowerCase().includes('changelog')) files.push(path);
    }
  }
}
for (const path of roots) await walk(join(root, path));
const missing = [];
for (const file of files) {
  const source = await readFile(file, 'utf8');
  for (const match of source.matchAll(
    /@openviking\/react(?:\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)?/g,
  )) {
    const entry = `.${match[0].slice('@openviking/react'.length)}`;
    if (!exports.has(entry))
      missing.push(`${relative(root, file)} -> ${match[0]}`);
  }
}
if (missing.length > 0)
  throw new Error(
    `Consumer imports are not exported by @openviking/react:\n${missing.join('\n')}`,
  );
console.log(
  `Consumer package entry contract passed for ${files.length} files and ${exports.size} exports.`,
);
