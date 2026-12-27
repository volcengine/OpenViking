import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const GITHUB_DEMO_BASE =
  'https://github.com/volcengine/OpenViking/blob/main/frontend/docs/docs/_demos/';

function stripFrontmatter(source) {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) return { description: '', body: source };
  const descMatch = match[1].match(/^description:\s*(.+)$/m);
  const description = descMatch
    ? descMatch[1].trim().replace(/^['"]|['"]$/g, '')
    : '';
  return { description, body: match[2] };
}

function extractTitleAndSummary(body, explicitDescription) {
  const titleMatch = body.match(/^#\s+(.+)$/m);
  const title = titleMatch ? titleMatch[1].trim() : '';
  if (explicitDescription) return { title, description: explicitDescription };

  const afterTitle = titleMatch
    ? body.slice(titleMatch.index + titleMatch[0].length)
    : body;
  const paragraphs = afterTitle
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter(
      (block) =>
        block &&
        !block.startsWith('#') &&
        !block.startsWith('import ') &&
        !block.startsWith('|') &&
        !block.startsWith('```') &&
        !block.startsWith(':::') &&
        !block.startsWith('[') &&
        !block.startsWith('<!--'),
    );
  const first = (paragraphs[0] ?? '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  const sentence = first.split(/(?<=[.。])\s+/)[0] ?? first;
  if (sentence.length <= 220) {
    return { title, description: sentence };
  }
  const clipped = sentence.slice(0, 217).replace(/\s+\S*$/, '');
  return { title, description: `${clipped}...` };
}

function cleanDemoReference(relPath, pageDir) {
  const absPath = resolve(pageDir, relPath);
  const fileName = relPath.split('/').pop() ?? relPath;
  const source = readFileSync(absPath, 'utf8').trim();
  const usesPrivateImport =
    /from\s+['"]#/.test(source) || /from\s+['"]@rspress\//.test(source);

  if (!usesPrivateImport) {
    return `\`\`\`tsx\n${source}\n\`\`\``;
  }
  return `> Interactive documentation playground (${fileName}). Source: ${GITHUB_DEMO_BASE}${fileName} — refer to the standalone TSX snippets and API tables on this page for copy-pasteable host integration.`;
}

export function transformMdxToPlainMarkdown(rawSource, filePath) {
  const { description, body } = stripFrontmatter(rawSource);
  const pageDir = dirname(filePath);
  const lines = body.split(/\r?\n/);
  const output = [];
  let inFence = false;
  let fenceChar = '';
  let insideDetails = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const demoMatch = line.match(/^```tsx\s+file="([^"]+)"(?:\s+preview)?\s*$/);
    if (!inFence && demoMatch) {
      let j = i + 1;
      while (j < lines.length && !/^```\s*$/.test(lines[j])) j++;
      output.push(cleanDemoReference(demoMatch[1], pageDir));
      i = j;
      continue;
    }

    const fenceMatch = line.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceChar = fenceMatch[1][0];
      } else if (line[0] === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      output.push(line);
      continue;
    }
    if (inFence) {
      output.push(line);
      continue;
    }

    if (/^import\s+.*from\s+['"]@rspress\//.test(line)) continue;
    if (/^<\/?Tabs>\s*$/.test(line) || /^<\/Tab>\s*$/.test(line)) continue;

    const tabOpen = line.match(/^<Tab\s+label="([^"]+)"\s*>\s*$/);
    if (tabOpen) {
      output.push(`#### ${tabOpen[1]}`);
      continue;
    }

    const detailsOpen = line.match(/^:::details\s+(.+?)\s*$/);
    if (detailsOpen) {
      insideDetails = true;
      let k = i + 1;
      while (k < lines.length && lines[k].trim() === '') k++;
      if (k < lines.length && !/^#{1,6}\s+/.test(lines[k].trim())) {
        output.push(`#### ${detailsOpen[1]}`);
      }
      continue;
    }

    if (insideDetails && /^:::\s*$/.test(line)) {
      insideDetails = false;
      continue;
    }

    output.push(
      line
        .replace(/<span\s+id="[^"]*"\s*\/>/g, '')
        .replace(/\{\/\*[\s\S]*?\*\/\}/g, ''),
    );
  }

  const markdown =
    output
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim() + '\n';
  return { ...extractTitleAndSummary(markdown, description), markdown };
}
