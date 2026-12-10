import { extractRequestIdFromText } from '../../client/response.js';

export interface ErrorDiagnostics {
  code?: string;
  statusCode?: number;
  requestId?: string;
  logId?: string;
}

function readHeaderValue(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const target = name.toLowerCase();
  if (typeof (headers as { get?: unknown }).get === 'function') {
    const val = (headers as { get: (k: string) => unknown }).get(name);
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  for (const [key, val] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === target && typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return undefined;
}

/** 通用提取任意错误对象（含 OvClientError / RequestError / TOP / AxiosError / cause 链）的诊断信息。 */
export function readErrorDiagnostics(
  error: unknown,
  fallbackText?: string,
  depth = 0,
): ErrorDiagnostics {
  if (!error || typeof error !== 'object' || depth > 4) {
    const requestId = extractRequestIdFromText(fallbackText);
    return requestId ? { requestId } : {};
  }
  const record = error as Record<string, unknown>;
  const response =
    record.response && typeof record.response === 'object'
      ? (record.response as Record<string, unknown>)
      : undefined;
  const responseData =
    response?.data && typeof response.data === 'object'
      ? (response.data as Record<string, unknown>)
      : undefined;
  const metadata =
    responseData?.ResponseMetadata &&
    typeof responseData.ResponseMetadata === 'object'
      ? (responseData.ResponseMetadata as Record<string, unknown>)
      : undefined;
  const metadataError =
    metadata?.Error && typeof metadata.Error === 'object'
      ? (metadata.Error as Record<string, unknown>)
      : undefined;
  const nested =
    record.cause !== undefined
      ? readErrorDiagnostics(record.cause, undefined, depth + 1)
      : {};

  const code =
    (typeof record.code === 'string' && record.code.trim()) ||
    (typeof metadataError?.Code === 'string' && metadataError.Code.trim()) ||
    nested.code ||
    undefined;
  const rawStatus = record.statusCode ?? record.status ?? response?.status;
  const statusCode =
    typeof rawStatus === 'number' && Number.isFinite(rawStatus) && rawStatus > 0
      ? rawStatus
      : nested.statusCode;
  const messageText =
    typeof record.message === 'string' ? record.message : undefined;
  const backendMessageText =
    typeof record.backendMessage === 'string'
      ? record.backendMessage
      : undefined;
  const logId =
    (typeof record.logId === 'string' && record.logId.trim()) ||
    readHeaderValue(response?.headers, 'x-tt-logid') ||
    nested.logId ||
    undefined;
  const requestId =
    (typeof record.requestId === 'string' && record.requestId.trim()) ||
    (typeof metadata?.RequestId === 'string' && metadata.RequestId.trim()) ||
    (typeof responseData?.request_id === 'string' &&
      responseData.request_id.trim()) ||
    readHeaderValue(response?.headers, 'x-request-id') ||
    nested.requestId ||
    extractRequestIdFromText(backendMessageText) ||
    extractRequestIdFromText(messageText) ||
    extractRequestIdFromText(fallbackText) ||
    logId ||
    undefined;

  return {
    ...(code ? { code } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(requestId ? { requestId } : {}),
    ...(logId && logId !== requestId ? { logId } : {}),
  };
}
