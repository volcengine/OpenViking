import {
  NAMED_ICON_ENTRIES,
  VIKING_BOT_ICON_ENTRIES,
  type IconGroupId,
} from './icons-catalog-data';
import { FILE_TYPE_ICON_ENTRIES } from './icons-file-type-data';

export interface SearchableIconDoc {
  id: string;
  group: IconGroupId;
  title: string;
  subtitle?: string;
  corpus: string;
  semanticText: string;
}

export const ALL_SEARCHABLE_ICONS: readonly SearchableIconDoc[] = [
  ...NAMED_ICON_ENTRIES.map((item) => ({
    id: item.id,
    group: item.group,
    title: item.name,
    corpus: `${item.name} ${item.keywords}`.toLowerCase(),
    semanticText: `${item.name}: ${item.keywords}`,
  })),
  ...VIKING_BOT_ICON_ENTRIES.map((item) => ({
    id: item.id,
    group: item.group,
    title: item.name,
    subtitle: 'VikingBotIcon',
    corpus: `vikingboticon ${item.name} ${item.keywords}`.toLowerCase(),
    semanticText: `VikingBotIcon ${item.name}: ${item.keywords}`,
  })),
  ...FILE_TYPE_ICON_ENTRIES.map((item) => ({
    id: item.id,
    group: item.group,
    title: item.key,
    subtitle: item.sample,
    corpus: `${item.key} ${item.sample} ${item.keywords}`.toLowerCase(),
    semanticText: `file type ${item.key} (${item.sample}): ${item.keywords}`,
  })),
];

function isSubsequence(needle: string, haystack: string): boolean {
  let cursor = 0;
  for (let i = 0; i < haystack.length && cursor < needle.length; i += 1) {
    if (haystack[i] === needle[cursor]) cursor += 1;
  }
  return cursor === needle.length;
}

export function scoreKeywordMatch(
  doc: SearchableIconDoc,
  query: string,
): number {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return 1;
  const title = doc.title.toLowerCase();
  if (title === normalized) return 100;
  if (title.startsWith(normalized)) return 82;
  if (title.includes(normalized)) return 68;

  const tokens = normalized.split(/[\s/_.-]+/).filter(Boolean);
  if (tokens.length === 0) return 1;

  let total = 0;
  for (const token of tokens) {
    if (title.includes(token)) {
      total += 45;
    } else if (doc.corpus.includes(token)) {
      total += 30;
    } else if (token.length >= 2 && isSubsequence(token, title)) {
      total += 16;
    } else {
      return 0;
    }
  }
  return total / tokens.length;
}

export function rankIcons(
  query: string,
  semanticScores: ReadonlyMap<string, number> | null,
): ReadonlyMap<string, number> {
  const scores = new Map<string, number>();
  const trimmed = query.trim();
  if (!trimmed) {
    for (const doc of ALL_SEARCHABLE_ICONS) scores.set(doc.id, 1);
    return scores;
  }

  for (const doc of ALL_SEARCHABLE_ICONS) {
    const keywordScore = scoreKeywordMatch(doc, trimmed);
    const semanticScore = semanticScores?.get(doc.id) ?? 0;
    // Hybrid fusion: exact/keyword hits always stay ranked high; semantic hits
    // above cosine threshold (0.48) surface conceptually related icons too.
    if (keywordScore > 0) {
      scores.set(doc.id, keywordScore + semanticScore * 20);
    } else if (semanticScore >= 0.48) {
      scores.set(doc.id, semanticScore * 45);
    }
  }
  return scores;
}
