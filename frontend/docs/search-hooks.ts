import type {
  AfterSearch,
  DefaultMatchResult,
  DefaultMatchResultItem,
} from '@rspress/core/theme';
import {
  getSemanticStatus,
  preloadDocsSemanticCorpus,
  querySemanticCorpus,
  warmupSemanticWorker,
} from './semantic/semantic-client';

const MIN_SEMANTIC_SCORE = 0.48;
const RELATIVE_SCORE_DROP = 0.14;
const MAX_SEMANTIC_RESULTS = 6;
const MAX_PER_PAGE = 2;

function detectDocsLang(): 'zh' | 'en' {
  if (typeof window === 'undefined') return 'zh';
  return /^\/(?:ui\/)?en(?:\/|$)/.test(window.location.pathname) ? 'en' : 'zh';
}

function normalizeLink(link: string): string {
  const withoutBase = link.replace(/^\/ui(?=\/)/, '');
  return withoutBase.replace(/\/#/, '#');
}

function stripHash(link: string): string {
  return link.split('#')[0] ?? link;
}

export const afterSearch: AfterSearch = async (query, matchedResult) => {
  const trimmed = query.trim();
  if (trimmed.length < 2) return;

  const lang = detectDocsLang();
  warmupSemanticWorker();
  const chunkMap = await preloadDocsSemanticCorpus(lang);
  if (!chunkMap || getSemanticStatus() !== 'ready') return;

  const primaryGroup = matchedResult.find(
    (group): group is DefaultMatchResult =>
      String(group.renderType) === 'default',
  );
  if (!primaryGroup) return;

  const scores = await querySemanticCorpus(`docs-${lang}`, trimmed, {
    topK: 12,
    timeoutMs: 1200,
  });
  if (scores.size === 0) return;

  const ranked = Array.from(scores.entries()).sort((a, b) => b[1] - a[1]);
  const topScore = ranked[0]?.[1] ?? 0;
  const floor = Math.max(MIN_SEMANTIC_SCORE, topScore - RELATIVE_SCORE_DROP);

  const seenLinks = new Set<string>();
  const pageCount = new Map<string, number>();
  for (const item of primaryGroup.result) {
    const normalized = normalizeLink(item.link);
    seenLinks.add(normalized);
    const page = stripHash(normalized);
    pageCount.set(page, (pageCount.get(page) ?? 0) + 1);
  }

  let added = 0;
  for (const [id, score] of ranked) {
    if (added >= MAX_SEMANTIC_RESULTS || score < floor) break;
    const chunk = chunkMap.get(id);
    if (!chunk) continue;
    const normalized = normalizeLink(chunk.link);
    const page = stripHash(normalized);
    if (seenLinks.has(normalized)) continue;
    if ((pageCount.get(page) ?? 0) >= MAX_PER_PAGE) continue;

    const statement =
      chunk.header === chunk.title
        ? chunk.snippet
        : `${chunk.header} · ${chunk.snippet}`;
    const entry: DefaultMatchResultItem = {
      type: 'content',
      title: chunk.title,
      header: chunk.header,
      link: chunk.link,
      query: trimmed,
      highlightInfoList: [],
      statement,
    };
    primaryGroup.result.push(entry);
    seenLinks.add(normalized);
    pageCount.set(page, (pageCount.get(page) ?? 0) + 1);
    added += 1;
  }
};
