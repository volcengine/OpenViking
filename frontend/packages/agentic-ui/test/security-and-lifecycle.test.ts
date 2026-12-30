import { deflateRawSync } from 'node:zlib';
import * as XLSX from 'xlsx';
import { CadReadBudgetError, Spline, configureCadReadBudget } from '@node-projects/acad-ts';
import { TABLE_RUNTIME_LIMITS } from '../src/components/file-viewer/adapters/table/runtime-limits';
import { XLSX_WORKER_PROTOCOL_VERSION } from '../src/components/file-viewer/adapters/table/types';
import { parseXlsxInWorker } from '../src/components/file-viewer/adapters/table/xlsxController';
import { parseXlsxBuffer } from '../src/components/file-viewer/adapters/table/xlsxParser';
import { extractAndRebuildSafeXlsxZip } from '../src/components/file-viewer/adapters/table/xlsxPreflight';
import { resolveSafeHttpUrl } from '../src/components/sender/component/RichTextArea/extension/LinkTagSlot';
import { BrowserPcm16Recorder } from '../src/voice/realtime/audio';

describe('LinkTagSlot URL protocol guard', () => {
  test.each([
    ['https://example.com/docs?q=1', 'https://example.com/docs?q=1'],
    ['  http://example.com/path  ', 'http://example.com/path'],
    ['javascript:alert(1)', null],
    ['JAVASCRIPT:alert(1)', null],
    ['data:text/html,<script>alert(1)</script>', null],
    ['vbscript:msgbox(1)', null],
    ['file:///etc/passwd', null],
    ['/relative/path', null],
    ['', null],
    ['not a valid url', null],
  ])('resolveSafeHttpUrl(%s) -> %s', (input, expected) => {
    expect(resolveSafeHttpUrl(input)).toBe(expected);
  });
});

describe('BrowserPcm16Recorder cancellation safety', () => {
  const originalMediaDevices = navigator.mediaDevices;
  const originalAudioContext = globalThis.AudioContext;
  const originalAudioWorkletNode = globalThis.AudioWorkletNode;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  afterEach(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: originalMediaDevices,
    });
    globalThis.AudioContext = originalAudioContext;
    globalThis.AudioWorkletNode = originalAudioWorkletNode;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  test('stops late MediaStream tracks when stop() is called before getUserMedia resolves', async () => {
    let resolveStream!: (stream: MediaStream) => void;
    const getUserMedia = rs.fn(
      () =>
        new Promise<MediaStream>((resolve) => {
          resolveStream = resolve;
        }),
    );
    const audioContextCtor = rs.fn();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    globalThis.AudioContext = audioContextCtor as unknown as typeof AudioContext;
    globalThis.AudioWorkletNode =
      class MockWorkletNode {} as unknown as typeof AudioWorkletNode;

    const recorder = new BrowserPcm16Recorder();
    const startPromise = recorder.start({
      onChunk: rs.fn(),
      onLevel: rs.fn(),
    });
    await recorder.stop();

    const stopTrack = rs.fn();
    resolveStream({
      getTracks: () => [{ stop: stopTrack }],
    } as unknown as MediaStream);
    await startPromise;

    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(audioContextCtor).not.toHaveBeenCalled();
  });

  test('closes AudioContext and stops tracks when stop() is called during addModule', async () => {
    let resolveAddModule!: () => void;
    const stopTrack = rs.fn();
    const closeContext = rs.fn(async () => {});
    const revokeObjectURL = rs.fn();

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: rs.fn(async () => ({
          getTracks: () => [{ stop: stopTrack }],
        })),
      },
    });
    URL.createObjectURL = rs.fn(() => 'blob:mock-worklet');
    URL.revokeObjectURL = revokeObjectURL;
    globalThis.AudioWorkletNode =
      class MockWorkletNode {} as unknown as typeof AudioWorkletNode;
    globalThis.AudioContext = class MockAudioContext {
      state = 'running';
      sampleRate = 48_000;
      audioWorklet = {
        addModule: () =>
          new Promise<void>((resolve) => {
            resolveAddModule = resolve;
          }),
      };
      close = closeContext;
    } as unknown as typeof AudioContext;

    const recorder = new BrowserPcm16Recorder();
    const startPromise = recorder.start({
      onChunk: rs.fn(),
      onLevel: rs.fn(),
    });
    await Promise.resolve();
    await recorder.stop();
    resolveAddModule();
    await startPromise;

    expect(stopTrack).toHaveBeenCalled();
    expect(closeContext).toHaveBeenCalled();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-worklet');
  });
});

describe('acad-ts Spline._computeNurb iterative budget safety', () => {
  test('evaluates cubic B-spline basis partition of unity accurately', () => {
    const knots = [0, 0, 0, 0, 1, 2, 3, 3, 3, 3];
    const degree = 3;
    const u = 1.4;
    let sum = 0;
    for (let i = 0; i < 6; i++) {
      const val = (Spline as unknown as {
        _computeNurb: (k: number[], idx: number, p: number, param: number) => number;
      })._computeNurb(knots, i, degree, u);
      expect(val).toBeGreaterThanOrEqual(0);
      sum += val;
    }
    expect(sum).toBeCloseTo(1, 10);
  });

  test('enforces CAD step budget for high-degree splines without exponential recursion', () => {
    const degree = 64;
    const knots = Array.from({ length: degree * 2 + 2 }, (_, idx) => idx);
    const computeNurb = (
      Spline as unknown as {
        _computeNurb: (k: number[], idx: number, p: number, param: number) => number;
      }
    )._computeNurb;

    try {
      configureCadReadBudget({
        maxAllocationBytes: 1024 * 1024,
        maxOperations: 100_000,
        timeoutMs: 5_000,
      });
      const result = computeNurb(knots, 0, degree, degree + 0.5);
      expect(Number.isFinite(result)).toBe(true);

      configureCadReadBudget({
        maxAllocationBytes: 1024 * 1024,
        maxOperations: 500,
        timeoutMs: 5_000,
      });
      expect(() => computeNurb(knots, 0, degree, degree + 0.5)).toThrow(CadReadBudgetError);
    } finally {
      configureCadReadBudget(null);
    }
  });
});

const crc32Table = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

const testCrc32 = (data: Uint8Array): number => {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = crc32Table[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const createCustomZip = (
  entries: Array<{
    compressedData: Uint8Array;
    declaredCompressedSize?: number;
    declaredUncompressedSize?: number;
    localUncompressedSize?: number;
    method: 0 | 8;
    name: string;
    overrideLocalOffset?: number;
    rawData: Uint8Array;
  }>,
): ArrayBuffer => {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  const offsets: number[] = [];
  let cursor = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const crc = testCrc32(entry.rawData);
    const cdComp = entry.declaredCompressedSize ?? entry.compressedData.byteLength;
    const cdUncomp = entry.declaredUncompressedSize ?? entry.rawData.byteLength;
    const localUncomp = entry.localUncompressedSize ?? cdUncomp;

    const localOffset = entry.overrideLocalOffset ?? cursor;
    offsets.push(localOffset);

    if (entry.overrideLocalOffset === undefined) {
      const lfh = new Uint8Array(30 + nameBytes.byteLength);
      const lv = new DataView(lfh.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, entry.method, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, cdComp, true);
      lv.setUint32(22, localUncomp, true);
      lv.setUint16(26, nameBytes.byteLength, true);
      lfh.set(nameBytes, 30);
      localParts.push(lfh, entry.compressedData);
      cursor += lfh.byteLength + entry.compressedData.byteLength;
    }

    const cfh = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(cfh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, entry.method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, cdComp, true);
    cv.setUint32(24, cdUncomp, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(42, localOffset, true);
    cfh.set(nameBytes, 46);
    cdParts.push(cfh);
  }

  const cdOffset = cursor;
  const cdSize = cdParts.reduce((sum, p) => sum + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);

  const total = cdOffset + cdSize + 22;
  const result = new Uint8Array(total);
  let pos = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    result.set(part, pos);
    pos += part.byteLength;
  }
  return result.buffer;
};

describe('table adapter XLSX ZIP hardening and Worker isolation', () => {
  const buildMinimalXlsxBuffer = (): ArrayBuffer => {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      ['Name', 'Score'],
      ['Alice', 98],
    ]);
    XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
    const out = XLSX.write(wb, { bookType: 'xlsx', compression: true, type: 'array' }) as ArrayBuffer | Uint8Array;
    return out instanceof ArrayBuffer ? out : out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
  };

  test('parses valid deflated XLSX through bounded streaming inflate and Store ZIP rebuild', async () => {
    const buffer = buildMinimalXlsxBuffer();
    const prepared = await parseXlsxBuffer(buffer);
    expect(prepared.isPartial).toBe(false);
    expect(prepared.isTextFormat).toBe(false);
    const sheets = prepared.workbookData.sheets as Record<string, { name: string; cellData: Record<number, Record<number, { v: unknown }>> }>;
    const firstSheet = Object.values(sheets)[0];
    expect(firstSheet?.name).toBe('Sheet1');
    expect(firstSheet?.cellData[0]?.[0]?.v).toBe('Name');
    expect(firstSheet?.cellData[1]?.[1]?.v).toBe(98);
  });

  test('rejects forged uncompressed size whose actual deflated output exceeds budget', async () => {
    const bombPayload = new Uint8Array(128 * 1024).fill(0x41);
    const deflated = new Uint8Array(deflateRawSync(bombPayload));
    const xml = new TextEncoder().encode('<x/>');
    const buffer = createCustomZip([
      { compressedData: xml, method: 0, name: '[Content_Types].xml', rawData: xml },
      { compressedData: xml, method: 0, name: '_rels/.rels', rawData: xml },
      {
        compressedData: deflated,
        declaredUncompressedSize: 64,
        localUncompressedSize: 64,
        method: 8,
        name: 'xl/workbook.xml',
        rawData: bombPayload,
      },
    ]);

    await expect(
      extractAndRebuildSafeXlsxZip(buffer, {
        ...TABLE_RUNTIME_LIMITS,
        zipMaxEntryBytes: 1024,
        zipMaxTotalBytes: 2048,
      }),
    ).rejects.toMatchObject({ downloadReason: 'spreadsheet-security-limit' });
  });

  test('rejects mismatched local file header metadata before inflating', async () => {
    const xml = new TextEncoder().encode('<x/>');
    const buffer = createCustomZip([
      { compressedData: xml, method: 0, name: '[Content_Types].xml', rawData: xml },
      { compressedData: xml, method: 0, name: '_rels/.rels', rawData: xml },
      {
        compressedData: xml,
        declaredUncompressedSize: xml.byteLength,
        localUncompressedSize: xml.byteLength + 10,
        method: 0,
        name: 'xl/workbook.xml',
        rawData: xml,
      },
    ]);

    await expect(extractAndRebuildSafeXlsxZip(buffer)).rejects.toMatchObject({
      downloadReason: 'corrupt-or-unsupported-spreadsheet',
    });
  });

  test('rejects overlapping local ZIP entries', async () => {
    const xml = new TextEncoder().encode('<x/>');
    const buffer = createCustomZip([
      { compressedData: xml, method: 0, name: '[Content_Types].xml', rawData: xml },
      { compressedData: xml, method: 0, name: '_rels/.rels', rawData: xml },
      { compressedData: xml, method: 0, name: 'xl/workbook.xml', rawData: xml },
      {
        compressedData: xml,
        method: 0,
        name: 'xl/sheet1.xml',
        overrideLocalOffset: 0,
        rawData: xml,
      },
    ]);

    await expect(extractAndRebuildSafeXlsxZip(buffer)).rejects.toMatchObject({
      downloadReason: 'corrupt-or-unsupported-spreadsheet',
    });
  });

  test('aborts promptly on truncated deflate stream instead of hanging', async () => {
    const payload = new Uint8Array(512);
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] = (i * 73 + 19) & 0xff;
    }
    const deflated = new Uint8Array(deflateRawSync(payload));
    const truncated = deflated.subarray(0, Math.max(2, Math.floor(deflated.byteLength / 2)));
    const xml = new TextEncoder().encode('<x/>');
    const buffer = createCustomZip([
      { compressedData: xml, method: 0, name: '[Content_Types].xml', rawData: xml },
      { compressedData: xml, method: 0, name: '_rels/.rels', rawData: xml },
      {
        compressedData: truncated,
        declaredCompressedSize: truncated.byteLength,
        declaredUncompressedSize: payload.byteLength,
        method: 8,
        name: 'xl/workbook.xml',
        rawData: payload,
      },
    ]);

    await expect(extractAndRebuildSafeXlsxZip(buffer)).rejects.toMatchObject({
      downloadReason: 'corrupt-or-unsupported-spreadsheet',
    });
  });

  test('terminates XLSX Worker on timeout and falls back to download reason', async () => {
    const terminate = rs.fn();
    const postMessage = rs.fn();
    const mockWorker = {
      onerror: null as ((event: unknown) => void) | null,
      onmessage: null as ((event: MessageEvent) => void) | null,
      onmessageerror: null as ((event: unknown) => void) | null,
      postMessage,
      terminate,
    };

    const buffer = buildMinimalXlsxBuffer();
    const controller = new AbortController();
    const pending = parseXlsxInWorker(buffer, controller.signal, {
      bootTimeoutMs: 50,
      createWorker: () => {
        queueMicrotask(() => {
          mockWorker.onmessage?.({
            data: { type: 'ready', version: XLSX_WORKER_PROTOCOL_VERSION },
          } as MessageEvent);
        });
        return mockWorker as unknown as Worker;
      },
      timeoutMs: 30,
    });

    await expect(pending).rejects.toMatchObject({
      downloadReason: 'spreadsheet-security-limit',
    });
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledTimes(1);
  });

  test('terminates XLSX Worker immediately when AbortSignal fires', async () => {
    const terminate = rs.fn();
    const mockWorker = {
      onerror: null as ((event: unknown) => void) | null,
      onmessage: null as ((event: MessageEvent) => void) | null,
      onmessageerror: null as ((event: unknown) => void) | null,
      postMessage: rs.fn(),
      terminate,
    };

    const buffer = buildMinimalXlsxBuffer();
    const controller = new AbortController();
    const pending = parseXlsxInWorker(buffer, controller.signal, {
      createWorker: () => {
        queueMicrotask(() => {
          mockWorker.onmessage?.({
            data: { type: 'ready', version: XLSX_WORKER_PROTOCOL_VERSION },
          } as MessageEvent);
        });
        return mockWorker as unknown as Worker;
      },
      timeoutMs: 5_000,
    });

    await Promise.resolve();
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(terminate).toHaveBeenCalledTimes(1);
  });
});
