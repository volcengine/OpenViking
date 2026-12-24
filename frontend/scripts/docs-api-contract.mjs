import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(
  await readFile(join(root, 'packages/react/package.json'), 'utf8'),
);
const exports = new Set(Object.keys(manifest.exports));
const files = [];

async function walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === 'doc_build'
    )
      continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await walk(path);
    else if (
      entry.name.endsWith('.md') ||
      entry.name.endsWith('.mdx') ||
      entry.name.endsWith('.tsx')
    ) {
      if (!entry.name.toLowerCase().includes('changelog')) files.push(path);
    }
  }
}

await walk(join(root, 'docs/docs'));
for (const readme of [
  'packages/react/README.md',
  'packages/react/README_CN.md',
]) {
  files.push(join(root, readme));
}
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
    `Documentation references unexported package entries:\n${missing.join('\n')}`,
  );
console.log(
  `Documentation package entry contract passed for ${files.length} files and ${exports.size} exports.`,
);
