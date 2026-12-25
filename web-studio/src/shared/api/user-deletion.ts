type DeletionTask = { status: string; result?: { deleted?: boolean } }

// A 202 only schedules deletion. Never discard credentials on an ambiguous outcome.
export async function confirmUserDeletion(
  response: { task_id?: string; deleted?: boolean } | undefined,
  readTask: (id: string) => Promise<DeletionTask>,
): Promise<boolean> {
  if (!response?.task_id) return response?.deleted === true
  for (let attempt = 0; attempt < 30; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 1000))
    const task = await readTask(response.task_id)
    if (task.status === 'completed') return task.result?.deleted === true
    if (task.status !== 'pending' && task.status !== 'running') return false
  }
  return false
}
