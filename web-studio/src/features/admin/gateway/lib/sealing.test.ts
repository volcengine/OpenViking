import { describe, expect, it } from 'vitest'

import type { LogRecord } from '#/features/admin/gateway/lib/api'
import {
  sealCounts,
  sealError,
  sealErrorStreamed,
  sealedAnything,
  sealingOn,
  shownDegradation,
} from '#/features/admin/gateway/lib/sealing'

const NOW = 1_700_000_000

function record(fields: Partial<LogRecord> = {}): LogRecord {
  return { time: NOW, ...fields }
}

describe('sealError', () => {
  it('reads a sealing code from the error reason', () => {
    expect(
      sealError(record({ status: 503, error_reason: 'secret_seal_failed' })),
    ).toBe('secret_seal_failed')
    expect(
      sealError(
        record({ status: 400, error_reason: 'secret_seal_invalid_request' }),
      ),
    ).toBe('secret_seal_invalid_request')
  })

  it('reads a streamed unsealing failure from the stream error', () => {
    expect(
      sealError(record({ status: 200, stream_error: 'secret_unseal_failed' })),
    ).toBe('secret_unseal_failed')
  })

  it('tells a failure in a streaming reply from a refused request', () => {
    for (const code of [
      'secret_seal_failed',
      'secret_seal_invalid_request',
      'secret_unseal_failed',
    ]) {
      expect(
        sealErrorStreamed(
          record({ status: 200, error_reason: code, stream_error: code }),
        ),
      ).toBe(true)
      expect(sealErrorStreamed(record({ error_reason: code }))).toBe(false)
    }
    expect(
      sealErrorStreamed(
        record({
          error_reason: 'upstream_error',
          stream_error: 'upstream_event',
        }),
      ),
    ).toBe(false)
  })

  it('ignores other errors and records without any', () => {
    expect(sealError(record())).toBeUndefined()
    expect(
      sealError(
        record({
          status: 200,
          error_reason: 'upstream_error',
          stream_error: 'upstream_event',
        }),
      ),
    ).toBeUndefined()
  })
})

describe('shownDegradation', () => {
  it('leaves a failed tool loop to the sealing error that ended it', () => {
    expect(
      shownDegradation(
        record({
          degradation: 'hidden_tool_loop_failed',
          stream_error: 'secret_seal_failed',
        }),
      ),
    ).toBeUndefined()
  })

  it('keeps every other degradation', () => {
    expect(
      shownDegradation(record({ degradation: 'hidden_tool_loop_failed' })),
    ).toBe('hidden_tool_loop_failed')
    expect(
      shownDegradation(
        record({
          degradation: 'capture_parse_failure',
          error_reason: 'secret_unseal_failed',
        }),
      ),
    ).toBe('capture_parse_failure')
    expect(shownDegradation(record())).toBeUndefined()
  })
})

describe('sealingOn and sealCounts', () => {
  it('treats any recorded count, even 0, as sealing on', () => {
    expect(sealingOn(record({ secrets_sealed: 0 }))).toBe(true)
    expect(sealingOn(record({ secrets_enrolled: 1 }))).toBe(true)
    expect(sealingOn(record({ secrets_unsealed: 0 }))).toBe(true)
    expect(sealingOn(record())).toBe(false)
  })

  it('defaults missing counts to 0', () => {
    expect(sealCounts(record())).toEqual({
      sealed: 0,
      enrolled: 0,
      unsealed: 0,
    })
    expect(
      sealCounts(record({ secrets_sealed: 3, secrets_unsealed: 2 })),
    ).toEqual({ sealed: 3, enrolled: 0, unsealed: 2 })
  })

  it('reports activity when any count is above 0', () => {
    expect(sealedAnything(sealCounts(record({ secrets_sealed: 0 })))).toBe(
      false,
    )
    expect(sealedAnything(sealCounts(record({ secrets_enrolled: 1 })))).toBe(
      true,
    )
    expect(sealedAnything(sealCounts(record({ secrets_unsealed: 1 })))).toBe(
      true,
    )
  })
})
