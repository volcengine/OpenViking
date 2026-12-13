import { NewCompile } from '#/features/workbench/compile/new'
import { isCompileName } from '#/features/workbench/compile/lib/api'
import { createFileRoute } from '@tanstack/react-router'

function resolveCompileName(search: Record<string, unknown>) {
  const value = search.name ?? search.compileName
  return typeof value === 'string' && isCompileName(value) ? value : undefined
}

export const Route = createFileRoute('/compile/new')({
  validateSearch: (
    s: Record<string, unknown>,
  ): {
    fromTask?: string
    from?: string
    target?: string
    compileName?: string
  } => ({
    compileName: resolveCompileName(s),
    target:
      typeof s.target === 'string' && s.target.startsWith('viking://')
        ? s.target
        : undefined,
    fromTask: typeof s.fromTask === 'string' ? s.fromTask : undefined,
    from:
      typeof s.from === 'string' && s.from.startsWith('viking://')
        ? s.from
        : undefined,
  }),
  component: NewCompile,
})
