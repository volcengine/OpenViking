import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { collectDocsChunks, type DocSemanticChunk } from './docs-chunker';
import {
  SEMANTIC_MODEL_ID,
  computeTextsHash,
  embedAndQuantize,
} from './semantic-embedder';

export interface StaticDocsVectorsFile {
  model: string;
  lang: 'zh' | 'en';
  hash: string;
  dim: number;
  chunks: DocSemanticChunk[];
  scales: number[];
  int8Base64: string;
}

function isCacheValid(
  outputPath: string,
  lang: 'zh' | 'en',
  hash: string,
  count: number,
): boolean {
  if (!existsSync(outputPath)) return false;
  try {
    const existing = JSON.parse(
      readFileSync(outputPath, 'utf8'),
    ) as Partial<StaticDocsVectorsFile>;
    return (
      existing.model === SEMANTIC_MODEL_ID &&
      existing.lang === lang &&
      existing.hash === hash &&
      existing.chunks?.length === count &&
      typeof existing.int8Base64 === 'string' &&
      existing.int8Base64.length > 0
    );
  } catch {
    return false;
  }
}

export async function generateDocsVectorsIfChanged(
  docsRoot: string,
): Promise<void> {
  const langs: readonly ('zh' | 'en')[] = ['zh', 'en'];
  for (const lang of langs) {
    const langRoot = join(docsRoot, 'docs', lang);
    const outputPath = join(
      docsRoot,
      'docs/public/semantic',
      `docs-vectors-${lang}.json`,
    );
    const chunks = collectDocsChunks(lang, langRoot);
    const hash = computeTextsHash(
      chunks.map((chunk) => ({ id: chunk.id, text: chunk.embedText })),
    );
    if (isCacheValid(outputPath, lang, hash, chunks.length)) continue;

    console.log(
      `[docs-semantic] ${lang} docs hash changed (${hash}); precomputing ${chunks.length} section vectors...`,
    );
    try {
      const { dim, scales, int8Base64 } = await embedAndQuantize(
        chunks.map((chunk) => chunk.embedText),
      );
      const payload: StaticDocsVectorsFile = {
        model: SEMANTIC_MODEL_ID,
        lang,
        hash,
        dim,
        chunks: chunks.map(({ id, title, header, link, snippet }) => ({
          id,
          title,
          header,
          link,
          snippet,
        })),
        scales,
        int8Base64,
      };
      mkdirSync(dirname(outputPath), { recursive: true });
      const serialized = `${JSON.stringify(payload)}\n`;
      writeFileSync(outputPath, serialized, 'utf8');
      console.log(
        `[docs-semantic] Wrote ${lang} doc vectors (${Buffer.byteLength(serialized)} bytes).`,
      );
    } catch (error) {
      console.warn(
        `[docs-semantic] Skipped ${lang} doc vector precompute (${error instanceof Error ? error.message : String(error)}).`,
      );
    }
  }
}
