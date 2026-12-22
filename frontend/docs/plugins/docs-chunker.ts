import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

export interface DocSemanticChunk {
  id: string;
  title: string;
  header: string;
  link: string;
  snippet: string;
}

export interface RawDocChunk extends DocSemanticChunk {
  embedText: string;
}

function walkMdxFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkMdxFiles(full));
    else if (entry.name.endsWith('.mdx')) results.push(full);
  }
  return results.sort();
}

function slugifyHeading(text: string, counts: Map<string, number>): string {
  const base = text
    .replace(/`([^`]+)`/g, '$1')
    .replace(/<[^>]+>/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  const key = base || 'section';
  const count = counts.get(key) ?? 0;
  counts.set(key, count + 1);
  return count === 0 ? key : `${key}-${count}`;
}

function stripMarkdown(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^import\s.+$/gm, ' ')
    .replace(/^export\s.+$/gm, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\|[-:\s|]+\|$/gm, ' ')
    .replace(/\|/g, ' ')
    .replace(/[#>*_`~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTitle(content: string, fallback: string): string {
  const fm = /^---\n([\s\S]*?)\n---/.exec(content);
  if (fm?.[1]) {
    const match = /^title:\s*['"]?(.+?)['"]?\s*$/m.exec(fm[1]);
    if (match?.[1]) return match[1].trim();
  }
  const h1 = /^#\s+(.+)$/m.exec(content);
  if (h1?.[1]) return h1[1].replace(/`([^`]+)`/g, '$1').trim();
  return fallback;
}

function toRoutePath(lang: 'zh' | 'en', relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/').replace(/\.mdx$/, '');
  const withoutIndex = normalized.endsWith('/index')
    ? `${normalized.slice(0, -'/index'.length)}/`
    : normalized === 'index'
      ? '/'
      : `/${normalized}`;
  const route = withoutIndex.startsWith('/')
    ? withoutIndex
    : `/${withoutIndex}`;
  return lang === 'en' ? `/en${route}` : route;
}

function splitFileIntoChunks(
  lang: 'zh' | 'en',
  langRoot: string,
  filePath: string,
): RawDocChunk[] {
  const rel = relative(langRoot, filePath).replace(/\\/g, '/');
  if (rel === 'index.mdx') return [];
  const raw = readFileSync(filePath, 'utf8');
  const title = extractTitle(raw, rel.replace(/\.mdx$/, ''));
  const routePath = toRoutePath(lang, rel);
  const body = raw.replace(/^---\n[\s\S]*?\n---\n?/, '');
  const slugCounts = new Map<string, number>();
  const chunks: RawDocChunk[] = [];
  let inFence = false;
  let currentHeader = title;
  let currentAnchor = '';
  let buffer: string[] = [];

  const flush = () => {
    const clean = stripMarkdown(buffer.join('\n'));
    if (clean.length < 18) return;
    const link = currentAnchor ? `${routePath}#${currentAnchor}` : routePath;
    chunks.push({
      id: `${lang}:${link}`,
      title,
      header: currentHeader,
      link,
      snippet: clean.slice(0, 120),
      embedText: `${title} - ${currentHeader}: ${clean.slice(0, 420)}`,
    });
  };

  for (const line of body.split('\n')) {
    if (/^`{3,}/.test(line.trim())) {
      inFence = !inFence;
      buffer.push(line);
      continue;
    }
    if (!inFence) {
      const h2 = /^##\s+(.+)$/.exec(line);
      if (h2?.[1]) {
        flush();
        currentHeader = h2[1].replace(/`([^`]+)`/g, '$1').trim();
        currentAnchor = slugifyHeading(currentHeader, slugCounts);
        buffer = [];
        continue;
      }
      if (/^#\s+/.test(line)) continue;
    }
    buffer.push(line);
  }
  flush();
  return chunks;
}

export function collectDocsChunks(
  lang: 'zh' | 'en',
  langRoot: string,
): RawDocChunk[] {
  return walkMdxFiles(langRoot).flatMap((file) =>
    splitFileIntoChunks(lang, langRoot, file),
  );
}
