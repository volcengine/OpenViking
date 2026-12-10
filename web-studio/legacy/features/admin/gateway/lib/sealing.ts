import type { LogRecord } from '#legacy/features/admin/gateway/lib/api'

/** Error codes of a request that Seal secrets could not seal or unseal. */
const SEAL_ERRORS = [
  'secret_seal_failed',
  'secret_seal_invalid_request',
  'secret_unseal_failed',
] as const

export type SealError = (typeof SEAL_ERRORS)[number]

function isSealError(code?: string): code is SealError {
  return (SEAL_ERRORS as readonly (string | undefined)[]).includes(code)
}

/**
 * Why sealing failed for this request, if it did. A reply that was already
 * streaming keeps the upstream's status and names the error in `stream_error`.
 */
export function sealError(record: LogRecord): SealError | undefined {
  if (isSealError(record.error_reason)) return record.error_reason
  if (isSealError(record.stream_error)) return record.stream_error
  return undefined
}

/** True when the sealing error ended a reply that was already streaming. */
export function sealErrorStreamed(record: LogRecord): boolean {
  return isSealError(record.stream_error)
}

/**
 * The degradation to explain. A tool loop that sealing ended is also recorded
 * as `hidden_tool_loop_failed`, whose text blames a model call; the sealing
 * error already says what happened.
 */
export function shownDegradation(record: LogRecord): string | undefined {
  return record.degradation === 'hidden_tool_loop_failed' && sealError(record)
    ? undefined
    : record.degradation
}

/** True when Seal secrets handled the request: any of its counts is recorded. */
export function sealingOn(record: LogRecord): boolean {
  return (
    record.secrets_sealed !== undefined ||
    record.secrets_enrolled !== undefined ||
    record.secrets_unsealed !== undefined
  )
}

export type SealCounts = { sealed: number; enrolled: number; unsealed: number }

/** Sealed texts, newly stored values and unsealed references; 0 when absent. */
export function sealCounts(record: LogRecord): SealCounts {
  return {
    sealed: record.secrets_sealed ?? 0,
    enrolled: record.secrets_enrolled ?? 0,
    unsealed: record.secrets_unsealed ?? 0,
  }
}

/** True when sealing replaced, stored or unsealed anything. */
export function sealedAnything(counts: SealCounts): boolean {
  return counts.sealed > 0 || counts.enrolled > 0 || counts.unsealed > 0
}
