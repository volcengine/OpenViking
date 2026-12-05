import { parseWikiFileConflicts } from './wiki-conflicts.js';
import { splitWikiMetadata } from './wiki-metadata.js';

type Span = { start: number; end: number };
export type WikiManualConflictErrorCode =
  'metadata-invalid' | 'record-mismatch' | 'body-unchanged' | 'time-invalid';

export class WikiManualConflictSaveError extends Error {
  constructor(readonly code: WikiManualConflictErrorCode) {
    super(code);
  }
}

const invalid = () => new WikiManualConflictSaveError('metadata-invalid');
const skipSpace = (source: string, offset: number) => {
  while (/\s/.test(source[offset] ?? '') && offset < source.length) offset++;
  return offset;
};

/** Locate raw JSON values without rounding unknown numeric evidence. */
function valueEnd(source: string, start: number): number {
  let string = false;
  let depth = 0;
  for (let offset = start; offset < source.length; offset++) {
    const character = source[offset];
    if (string) {
      if (character === '\\') offset++;
      else if (character === '"') {
        string = false;
        if (!depth) return offset + 1;
      }
    } else if (character === '"') string = true;
    else if (character === '{' || character === '[') depth++;
    else if (character === '}' || character === ']') {
      if (!depth) return offset;
      if (!--depth) return offset + 1;
    } else if (!depth && /[,\s]/.test(character ?? '')) return offset;
  }
  throw invalid();
}

function records(source: string): Span[] {
  const result: Span[] = [];
  let start = skipSpace(source, 0);
  while (start < source.length) {
    const end = valueEnd(source, start);
    result.push({ start, end });
    const next = skipSpace(source, end);
    start = skipSpace(source, source[next] === ',' ? next + 1 : next);
  }
  return result;
}

function fields(record: string): Map<string, Span> {
  const result = new Map<string, Span>();
  let start = skipSpace(record, 1);
  while (start < record.length - 1) {
    const end = valueEnd(record, start);
    const key: unknown = JSON.parse(record.slice(start, end));
    if (typeof key !== 'string' || result.has(key)) throw invalid();
    const colon = skipSpace(record, end);
    if (record[colon] !== ':') throw invalid();
    const valueStart = skipSpace(record, colon + 1);
    const valueStop = valueEnd(record, valueStart);
    result.set(key, { start: valueStart, end: valueStop });
    const next = skipSpace(record, valueStop);
    start = skipSpace(record, record[next] === ',' ? next + 1 : next);
  }
  return result;
}

/** Save the selected manual resolution with the body, retaining all other evidence. */
export function prepareWikiManualConflictSave(
  baseline: string,
  content: string,
  recordId: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  const parsed = parseWikiFileConflicts(baseline);
  const metadata = splitWikiMetadata(baseline);
  const draftMetadata = splitWikiMetadata(content);
  if (
    parsed.status !== 'available' ||
    metadata.payloads.length !== 1 ||
    !metadata.complete ||
    draftMetadata.payloads.length
  )
    throw invalid();
  const index = parsed.records.findIndex(({ id }) => id === recordId);
  const selected = parsed.records[index];
  if (!selected || selected.state !== 'unfixed')
    throw new WikiManualConflictSaveError('record-mismatch');
  if (parsed.document.replace(/\s/g, '') === content.replace(/\s/g, ''))
    throw new WikiManualConflictSaveError('body-unchanged');
  if (
    !Number.isSafeInteger(nowSeconds) ||
    nowSeconds < selected.beginTime ||
    !Number.isFinite(new Date(nowSeconds * 1000).getTime())
  )
    throw new WikiManualConflictSaveError('time-invalid');

  const footer = baseline.slice(parsed.document.length);
  const marker = /<!--\s*CONFLICTS_CONTENT(?![\p{L}\p{N}_])/u.exec(footer);
  if (!marker) throw invalid();
  const offset = marker.index + marker[0].length;
  const source = footer.slice(offset, footer.lastIndexOf('-->'));
  const spans = records(source);
  if (spans.length !== parsed.records.length) throw invalid();
  const allFields = spans.map(({ start, end }) =>
    fields(source.slice(start, end)),
  );
  const span = spans[index];
  if (!span) throw invalid();
  let record = source.slice(span.start, span.end);
  const replacements = Object.entries({
    state: 'fixed',
    fix_time: nowSeconds,
    resolution_basis: '人工修复',
    fix_plan:
      '用户手动解决内容冲突，修正后的内容如正文所示，后续更新的时候不能修改这部分内容',
  }).map(([key, value]) => {
    const field = allFields[index]?.get(key);
    if (!field) throw invalid();
    return { ...field, value: JSON.stringify(value) };
  });
  replacements
    .sort((left, right) => right.start - left.start)
    .forEach(({ start, end, value }) => {
      record = record.slice(0, start) + value + record.slice(end);
    });
  const updatedFooter =
    footer.slice(0, offset + span.start) +
    record +
    footer.slice(offset + span.end);
  return content + (content.endsWith('\n') ? '' : '\n') + updatedFooter;
}
