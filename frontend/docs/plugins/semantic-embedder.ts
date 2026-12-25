import { createHash } from 'node:crypto';

export const SEMANTIC_MODEL_ID = 'Xenova/bge-small-zh-v1.5';
const MODEL_HOSTS = ['https://huggingface.co/', 'https://hf-mirror.com/'];
const EMBED_BATCH_SIZE = 32;

type EmbeddingExtractor = (
  input: string[],
  opts: { pooling: 'cls'; normalize: boolean },
) => Promise<{ data: Float32Array; dims: number[] }>;

let cachedExtractor: EmbeddingExtractor | null = null;

export function computeTextsHash(
  entries: readonly { id: string; text: string }[],
): string {
  const digest = createHash('sha256');
  digest.update(`${SEMANTIC_MODEL_ID}\n`);
  for (const item of entries) {
    digest.update(`${item.id}=${item.text}\n`);
  }
  return digest.digest('hex').slice(0, 16);
}

async function getEmbedder(): Promise<EmbeddingExtractor> {
  if (cachedExtractor) return cachedExtractor;
  const { env, pipeline } = await import('@huggingface/transformers');
  env.allowLocalModels = false;
  for (const host of MODEL_HOSTS) {
    try {
      env.remoteHost = host;
      const created = await pipeline('feature-extraction', SEMANTIC_MODEL_ID, {
        dtype: 'q8',
      });
      cachedExtractor = (input, opts) => created(input, opts);
      return cachedExtractor;
    } catch {
      // Try next mirror host.
    }
  }
  throw new Error('Unable to download embedding model from any host');
}

export async function embedAndQuantize(
  texts: readonly string[],
): Promise<{ dim: number; scales: number[]; int8Base64: string }> {
  const extractor = await getEmbedder();
  let dim = 0;
  const chunks: Float32Array[] = [];

  for (let start = 0; start < texts.length; start += EMBED_BATCH_SIZE) {
    const batch = texts.slice(start, start + EMBED_BATCH_SIZE);
    const output = await extractor(batch, { pooling: 'cls', normalize: true });
    dim = output.dims[output.dims.length - 1] ?? 512;
    chunks.push(new Float32Array(output.data));
  }

  const quantized = new Int8Array(texts.length * dim);
  const scales: number[] = [];
  let rowIndex = 0;

  for (const chunk of chunks) {
    const rows = chunk.length / dim;
    for (let r = 0; r < rows; r += 1) {
      const srcOffset = r * dim;
      const dstOffset = rowIndex * dim;
      let maxAbs = 0;
      for (let j = 0; j < dim; j += 1) {
        const abs = Math.abs(chunk[srcOffset + j] ?? 0);
        if (abs > maxAbs) maxAbs = abs;
      }
      const scale = maxAbs > 0 ? maxAbs / 127 : 1;
      scales.push(Number(scale.toPrecision(6)));
      for (let j = 0; j < dim; j += 1) {
        const q = Math.round((chunk[srcOffset + j] ?? 0) / scale);
        quantized[dstOffset + j] = Math.max(-127, Math.min(127, q));
      }
      rowIndex += 1;
    }
  }

  return {
    dim,
    scales,
    int8Base64: Buffer.from(quantized.buffer).toString('base64'),
  };
}
