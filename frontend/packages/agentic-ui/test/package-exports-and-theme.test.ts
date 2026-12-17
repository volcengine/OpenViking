import fs from 'node:fs';
import path from 'node:path';

const packageRoot = path.resolve(import.meta.dirname, '..');
const srcRoot = path.join(packageRoot, 'src');

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(fullPath, out);
    } else if (/\.(ts|tsx|less|css)$/.test(entry.name)) {
      out.push(fullPath);
    }
  }
  return out;
}

describe('@openviking/agentic-ui package contract', () => {
  test('all concrete package.json exports resolve to existing files', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'),
    ) as {
      exports: Record<string, string | Record<string, string>>;
    };

    for (const [subpath, target] of Object.entries(pkg.exports)) {
      if (subpath.includes('*')) {
        continue;
      }
      const resolvedTargets =
        typeof target === 'string' ? [target] : Object.values(target);
      for (const relPath of resolvedTargets) {
        const fullPath = path.resolve(packageRoot, relPath);
        expect(
          fs.existsSync(fullPath),
          `missing export target for ${subpath}: ${relPath}`,
        ).toBe(true);
      }
    }
  });

  test('source files never import default @arco-design/web-react component styles (protects AML theme)', () => {
    const offenders: string[] = [];
    const forbidden = /@arco-design\/web-react\/(?:es|lib)\/[^'"\s]+\/style/;

    for (const file of collectSourceFiles(srcRoot)) {
      const content = fs.readFileSync(file, 'utf8');
      if (forbidden.test(content)) {
        offenders.push(path.relative(packageRoot, file));
      }
    }

    expect(offenders).toEqual([]);
  });
});
