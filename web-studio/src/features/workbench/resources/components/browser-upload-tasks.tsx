import { useTranslation } from 'react-i18next'

import { useResourceUpload } from '../resource-upload'
import { formatFileSize } from '../lib/upload'
import { Badge } from '#/shared/ui/badge'

export function BrowserUploadTasks() {
  const { t } = useTranslation('resources')
  const { tasks } = useResourceUpload()
  const localTasks = tasks.filter((task) => !task.serverTaskId)
  if (localTasks.length === 0) return null

  return (
    <section
      aria-label={t('processingTasks.title')}
      className="rounded-xl border bg-card px-4 py-3"
    >
      <h2 className="mb-2 text-sm font-medium">{t('processingTasks.title')}</h2>
      <ul className="divide-y">
        {localTasks.map((task) => (
          <li key={task.id} className="min-w-0 py-2 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 break-all">{task.fileName}</span>
              {task.fileSize !== null && (
                <span className="text-muted-foreground">
                  {formatFileSize(task.fileSize)}
                </span>
              )}
              <Badge
                variant={task.status === 'failed' ? 'destructive' : 'secondary'}
              >
                {t(`processingTasks.status.${task.status}`)}
                {task.status === 'uploading' &&
                  task.progress !== null &&
                  ` ${task.progress}%`}
              </Badge>
            </div>
            {task.status === 'failed' &&
              (task.errorCode || task.errorMessage || task.errorDetail) && (
                <details className="mt-1 text-destructive">
                  <summary className="w-fit cursor-pointer">
                    {t('processingTasks.toggleError')}
                  </summary>
                  {task.errorCode && (
                    <p className="font-mono">{task.errorCode}</p>
                  )}
                  {task.errorMessage && (
                    <p className="break-words">{task.errorMessage}</p>
                  )}
                  {task.errorDetail &&
                    task.errorDetail !== task.errorMessage && (
                      <p className="break-words font-mono">
                        {task.errorDetail}
                      </p>
                    )}
                </details>
              )}
          </li>
        ))}
      </ul>
    </section>
  )
}
