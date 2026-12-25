// The deletion fence revokes access before cleanup finishes. Never
// describe an accepted background task as a completed data deletion.
export function deletionStatus(
  result: Record<string, unknown> | undefined,
  accountId: string,
  userId: string,
) {
  if (
    (result?.account_id !== undefined && result.account_id !== accountId) ||
    (result?.user_id !== undefined && result.user_id !== userId)
  )
    return
  if (result?.deleted === true) return 'deleted'
  if (
    result?.status === 'deleting' &&
    typeof result.task_id === 'string' &&
    result.task_id.trim()
  )
    return 'deleting'
}
