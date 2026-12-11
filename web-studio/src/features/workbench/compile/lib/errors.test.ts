import {
  compileErrorKey,
  isNoShellConfirmation,
  isRejectedCompileSubmission,
} from '#/features/workbench/compile/lib/errors'
import { OvClientError } from '#/shared/api/ov-client/index'
import { expect, it } from 'vitest'

it.each([
  ['COMPILE_SCHEDULER_DISABLED', 'schedule.schedulerDisabled'],
  ['COMPILE_CREDENTIAL_INVALID', 'schedule.credentialInvalid'],
  ['COMPILE_CREDENTIAL_KEY_UNAVAILABLE', 'schedule.credentialKeyUnavailable'],
])('explains why a schedule save failed: %s', (reason, expected) => {
  expect(
    compileErrorKey(
      new OvClientError({
        code: 'FAILED_PRECONDITION',
        message: 'Schedule save rejected',
        details: { reason },
      }),
    ),
  ).toBe(expected)
})

it('recognises the refusal of a large compile without scripts as a rejection to confirm', () => {
  const refusal = new OvClientError({
    code: 'FAILED_PRECONDITION',
    message: 'This compile reads at least 100 source files',
    details: { reason: 'confirm_no_shell', file_count: 100 },
  })
  expect(compileErrorKey(refusal)).toBe('errors.confirmNoShell')
  expect(isNoShellConfirmation(refusal)).toBe(true)
  // No task was created, so the caller may send the request again.
  expect(isRejectedCompileSubmission(refusal)).toBe(true)
  expect(
    isNoShellConfirmation(
      new OvClientError({
        code: 'FAILED_PRECONDITION',
        message: 'Another precondition',
        details: { reason: 'other' },
      }),
    ),
  ).toBe(false)
})
