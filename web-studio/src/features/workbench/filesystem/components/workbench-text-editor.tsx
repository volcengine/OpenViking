import { PencilIcon } from 'lucide-react'
import { useTheme } from 'next-themes'
import { useEffect, useImperativeHandle, useRef, useState } from 'react'
import type { Ref } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'

import { saveFileContent } from '#/features/workbench/resources/lib/api'
import { getContentDownload } from '#/shared/api/ov-client'
import { CodeEditor } from '#/shared/components/code-editor'
import { fileNameFromUri } from '#/shared/lib/viking-fs'
import { Button } from '#/shared/ui/button'
import { useCustomPreviewEditing } from '../lib/use-custom-preview-editing'
import styles from '../workbench.module.css'

const MAX_EDIT_BYTES = 2 * 1024 * 1024

export type WorkbenchTextEditorHandle = {
  active: boolean
  busy: boolean
  clearActive: () => void
  confirmLeave: () => boolean
}

export function WorkbenchTextEditor({
  uri,
  ref,
  onDirtyChange,
  onSettled,
  onSaved,
}: {
  uri: string
  ref: Ref<WorkbenchTextEditorHandle>
  onDirtyChange: (dirty: boolean) => void
  onSettled: () => void
  onSaved: () => void
}) {
  const { t } = useTranslation(['resources', 'filesystem'])
  const { resolvedTheme } = useTheme()
  const [body, setBody] = useState<Element | null>(null)
  const [saveError, setSaveError] = useState<string>()
  const baseline = useRef('')
  const abort = useRef<AbortController | null>(null)
  const activeRef = useRef(false)
  const fileName = fileNameFromUri(uri)

  useEffect(
    () => () => {
      abort.current?.abort()
      onDirtyChange(false)
      if (activeRef.current) {
        activeRef.current = false
        onSettled()
      }
    },
    [onDirtyChange, onSettled],
  )

  const read = async (signal: AbortSignal) => {
    const response = await getContentDownload({
      query: { uri },
      responseType: 'blob',
      signal,
      throwOnError: true,
    })
    const blob = response.data as Blob
    if (blob.size > MAX_EDIT_BYTES) throw new Error(t('filePreview.editFailed'))
    const content = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    }).decode(await blob.arrayBuffer())
    if (content.includes('\0')) throw new Error(t('filePreview.editFailed'))
    signal.throwIfAborted()
    return content
  }

  const editor = useCustomPreviewEditing(
    uri,
    { fileName },
    {
      loadContent: async () => {
        const controller = new AbortController()
        abort.current = controller
        baseline.current = await read(controller.signal)
        return baseline.current
      },
      save: async (value) => {
        const signal = abort.current?.signal
        if (!signal) throw new DOMException('Edit cancelled', 'AbortError')
        setSaveError(undefined)
        const latest = await read(signal)
        if (latest === value) return
        if (latest !== baseline.current) {
          setSaveError(t('filesystem:ide.fileChangedDuringEdit'))
          throw new Error(t('filesystem:ide.fileChangedDuringEdit'))
        }
        await saveFileContent(uri, value, signal)
      },
      onSave: () => {
        onSettled()
        onSaved()
      },
      onCancel: onSettled,
    },
    onDirtyChange,
  )

  activeRef.current = editor.editing || editor.busy

  const clearActive = () => {
    activeRef.current = false
    editor.cancelEditing()
  }
  const confirmLeave = () => {
    if (editor.busy) return false
    if (editor.dirty && !window.confirm(t('filesystem:ide.discard')))
      return false
    clearActive()
    return true
  }
  const save = () => {
    if (editor.busy) return
    if (editor.dirty) void editor.saveEditing()
    else clearActive()
  }
  useImperativeHandle(ref, () => ({
    get active() {
      return activeRef.current
    },
    busy: editor.busy,
    clearActive,
    confirmLeave,
  }))

  const alert = editor.error && (
    <p role="alert" className="px-3 py-2 text-sm text-destructive">
      {saveError ?? t(`filePreview.${editor.error}`)}
    </p>
  )

  if (!editor.editing)
    return (
      <>
        <Button
          variant="ghost"
          size="icon-sm"
          className={styles.previewIconAction}
          aria-label={t('filePreview.edit')}
          title={t('filePreview.edit')}
          disabled={editor.busy}
          onClick={(event) => {
            // FileBrowser exposes toolbar slots. Keep the host editor in that tab's body.
            const panel = event.currentTarget.closest('[role="tabpanel"]')
            const target = panel?.querySelector(
              ':scope > .ov-file-preview__body',
            )
            if (!target) return
            setBody(target)
            setSaveError(undefined)
            void editor.startEditing()
          }}
        >
          <PencilIcon />
        </Button>
        {alert}
      </>
    )

  return (
    <div className={styles.textEditorActions}>
      <Button
        variant="outline"
        size="sm"
        onClick={confirmLeave}
        disabled={editor.busy}
      >
        {t('filePreview.cancel')}
      </Button>
      <Button size="sm" disabled={editor.busy} onClick={save}>
        {t('filePreview.save')}
      </Button>
      {body &&
        createPortal(
          <div
            className={styles.textEditor}
            onKeyDown={(event) => {
              if (
                !(event.metaKey || event.ctrlKey) ||
                event.key.toLowerCase() !== 's'
              )
                return
              event.preventDefault()
              save()
            }}
          >
            <CodeEditor
              initialContent={editor.draft ?? ''}
              filename={fileName}
              isDark={resolvedTheme === 'dark'}
              readOnly={editor.busy}
              ariaLabel={fileName}
              autoFocus
              onChange={editor.changeDraft}
            />
            {alert}
          </div>,
          body,
        )}
    </div>
  )
}
