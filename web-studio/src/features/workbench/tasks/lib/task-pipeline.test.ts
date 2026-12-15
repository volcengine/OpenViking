import { describe, expect, it } from 'vitest'

import type { PipelineTranslate } from '#/features/workbench/tasks/lib/task-pipeline'
import {
  completedQueueState,
  getTaskPipelineGroups,
  getTaskPipelineSteps,
} from '#/features/workbench/tasks/lib/task-pipeline'
import type { TaskRecord } from '#/features/workbench/tasks/lib/task-record'
import en from '#/i18n/locales/en/workspace'
import zh from '#/i18n/locales/zh-CN/workspace'

const TYPES = [
  'session_commit',
  'admin_reindex',
  'snapshot_restore_reindex',
  'connector_import',
  'add_resource',
  'add_skill',
]

function taskOf(task_type: string): TaskRecord {
  return {
    task_id: 't',
    task_type,
    status: 'running',
    result: {},
  } as TaskRecord
}

function namesOf(task: TaskRecord, t?: PipelineTranslate): string[] {
  const steps = getTaskPipelineSteps(task, t).map((s) => s.name)
  const groups = getTaskPipelineGroups(task, t).flatMap((g) =>
    g.type === 'serial' ? [g.step.name] : g.steps.map((s) => s.name),
  )
  return [...steps, ...groups]
}

describe('task pipeline labels', () => {
  it.each([
    ['en', en.tasksPage],
    ['zh-CN', zh.tasksPage],
  ])('resolves every step key to %s text', (_lng, namespace) => {
    const t = (key: string) =>
      key.split('.').reduce<any>((node, part) => node?.[part], namespace) ?? key

    for (const type of TYPES) {
      for (const name of namesOf(taskOf(type), t)) {
        // A key missing from the namespace comes back unresolved as "pipeline.step.<key>".
        expect(name).not.toMatch(/^pipeline\./)
        expect(name).not.toBe('')
      }
    }
  })

  it('falls back to the raw key when no translator is supplied', () => {
    expect(namesOf(taskOf('session_commit'))).toContain('sessionCommit')
  })
})

describe('task pipeline queue status', () => {
  it.each([
    [{ processed: 0, error_count: 0 }, 'empty'],
    [{ processed: 0, error_count: 1 }, 'failed'],
    [{ processed: 2 }, 'completed'],
    [undefined, 'completed'],
  ] as const)(
    'uses reported work for completed imports (%j)',
    (Embedding, state) => {
      const task = {
        task_type: 'add_resource',
        status: 'completed',
        result: { queue_status: { Semantic: { processed: 1 }, Embedding } },
      }
      expect(completedQueueState(task, 'Embedding')).toBe(state)
      const expected = [{ state: 'completed' }, { state }]
      expect(getTaskPipelineSteps(task).slice(1)).toMatchObject(expected)
      expect(getTaskPipelineGroups(task)[1]).toMatchObject({ steps: expected })
    },
  )

  it('keeps connector parsing separate from an empty semantic queue', () => {
    const task = {
      task_type: 'connector_import',
      status: 'completed',
      result: { queue_status: { Semantic: { processed: 0 } } },
    }
    expect(getTaskPipelineSteps(task).slice(2, 4)).toEqual([
      { name: 'externalParse', state: 'completed' },
      { name: 'semantic', state: 'empty' },
    ])
  })

  it('keeps missing queue entries optional', () => {
    const steps = getTaskPipelineSteps({
      result: {
        queue_status: {
          Semantic: { processed: 3 },
        },
      },
      status: 'running',
      task_type: 'add_resource',
    })

    expect(steps).toEqual([
      { name: 'externalParse', state: 'completed' },
      { count: 3, name: 'semantic', state: 'completed' },
      { count: undefined, name: 'embedding', state: 'running' },
    ])
  })
})
