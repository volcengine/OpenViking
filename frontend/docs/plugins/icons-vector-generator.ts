import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import catalogMeta from '../docs/_demos/icons-catalog-meta.json';
import { FILE_TYPE_ICON_ENTRIES } from '../docs/_demos/icons-file-type-data';
import {
  SEMANTIC_MODEL_ID,
  computeTextsHash,
  embedAndQuantize,
} from './semantic-embedder';

export interface StaticIconVectorsFile {
  model: string;
  hash: string;
  dim: number;
  ids: string[];
  scales: number[];
  int8Base64: string;
}

function collectIconSemanticDocs(): { id: string; text: string }[] {
  const named = (
    catalogMeta.named as [string, string, number, string, boolean][]
  ).map(([, name, , keywords]) => ({
    id: `icon:${name}`,
    text: `${name}: ${keywords}`,
  }));
  const bot = (catalogMeta.bot as [string, string][]).map(
    ([name, keywords]) => ({
      id: `bot:${name}`,
      text: `VikingBotIcon ${name}: ${keywords}`,
    }),
  );
  const fileTypes = FILE_TYPE_ICON_ENTRIES.map((item) => ({
    id: item.id,
    text: `file type ${item.key} (${item.sample}): ${item.keywords}`,
  }));
  return [...named, ...bot, ...fileTypes];
}

function isCacheValid(
  outputPath: string,
  hash: string,
  docCount: number,
): boolean {
  if (!existsSync(outputPath)) return false;
  try {
    const existing = JSON.parse(
      readFileSync(outputPath, 'utf8'),
    ) as Partial<StaticIconVectorsFile>;
    return (
      existing.model === SEMANTIC_MODEL_ID &&
      existing.hash === hash &&
      existing.ids?.length === docCount &&
      typeof existing.int8Base64 === 'string' &&
      existing.int8Base64.length > 0
    );
  } catch {
    return false;
  }
}

export async function generateVectorsIfChanged(
  outputPath: string,
): Promise<void> {
  const docs = collectIconSemanticDocs();
  const hash = computeTextsHash(docs);
  if (isCacheValid(outputPath, hash, docs.length)) return;

  console.log(
    `[icons-semantic] Icon catalog hash changed (${hash}); precomputing ${docs.length} vectors...`,
  );
  try {
    const { dim, scales, int8Base64 } = await embedAndQuantize(
      docs.map((item) => item.text),
    );
    const payload: StaticIconVectorsFile = {
      model: SEMANTIC_MODEL_ID,
      hash,
      dim,
      ids: docs.map((item) => item.id),
      scales,
      int8Base64,
    };
    mkdirSync(dirname(outputPath), { recursive: true });
    const serialized = `${JSON.stringify(payload)}\n`;
    writeFileSync(outputPath, serialized, 'utf8');
    console.log(
      `[icons-semantic] Wrote precomputed vectors (${Buffer.byteLength(serialized)} bytes).`,
    );
  } catch (error) {
    console.warn(
      `[icons-semantic] Skipped static vector precompute (${error instanceof Error ? error.message : String(error)}); browser fallback remains active.`,
    );
  }
}
