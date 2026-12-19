import { useAnalyticsRef } from '../../shared/analytics/context.js';
import { startOperation, errorKind } from '../../shared/analytics/reporter.js';
import { useRef, useState } from 'react';
import { useFilePreviewEditSession } from './use-file-preview-edit-session.js';
import { useFilePreviewVersionNote } from './use-file-preview-version-note.js';
import type { FilePreviewAnnotationTarget } from './file-preview-edit-context.js';

import type {
  FilePreviewEditorDocument,
  FilePreviewFileTab,
  FilePreviewTab,
} from './types.js';

/**
 * 文件页签的编辑态：进入编辑时向宿主取完整文本，保存成功才退出编辑。
 *
 * 进入编辑前用请求号作废旧请求，避免快速切换页签时迟到的结果写进新草稿；
 * 保存期间拦住重复提交与页签切换，失败时保留草稿。
 *
 * 受控模式下宿主可以直接改 `activeKey`，不经过 `switchTab`；因此这里比对页签
 * key，变化时在渲染期间就把草稿丢掉，否则会拿上一个页签的草稿去保存新页签。
 *
 * Editing state of a file tab. The full text is requested when editing starts,
 * and the draft only leaves editing after a successful save. A request id
 * invalidates stale loads when the tab changes quickly; duplicate saves and tab
 * switches are blocked while saving, and a failed save keeps the draft.
 *
 * Under a controlled `activeKey` the host can switch tabs without going through
 * `switchTab`, so the hook compares the active key and drops the draft during
 * render when it changes — otherwise the previous tab's draft would be saved to
 * the new one.
 */
export function useFilePreviewEditing(activeTabKey: string) {
  const analytics = useAnalyticsRef();
  const [editing, setEditing] = useState(false);
  const [loadingEdit, setLoadingEdit] = useState(false);
  const [editFailed, setEditFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFailure, setSaveFailure] = useState<{ reason: unknown }>();
  const [versionNotCreated, setVersionNotCreated] = useState(false);
  const { versionNoteKey, setVersionNoteKey, noteRequest, finishVersionNote } =
    useFilePreviewVersionNote(activeTabKey);
  const [draft, setDraft] = useState('');
  const original = useRef('');
  const [editorDetails, setEditorDetails] = useState<
    Pick<FilePreviewEditorDocument, 'annotations' | 'readOnlySuffix'> & {
      initialAnnotation?: FilePreviewAnnotationTarget;
    }
  >();
  const requestId = useRef(0);
  const loading = useRef(false);
  const pendingSave = useRef(false);
  const session = useFilePreviewEditSession(activeTabKey);
  // 上一次渲染时的页签 key。变化说明换了文件，草稿必须作废——在渲染期间直接
  // 处理，不放进 Effect，避免先渲染一帧旧草稿。
  const lastKey = useRef(activeTabKey);

  if (lastKey.current !== activeTabKey) {
    lastKey.current = activeTabKey;
    requestId.current += 1;
    loading.current = false;
    if (editing) setEditing(false);
    if (loadingEdit) setLoadingEdit(false);
    if (editFailed) setEditFailed(false);
    if (saveFailure) setSaveFailure(undefined);
    if (versionNotCreated) setVersionNotCreated(false);
    if (draft) setDraft('');
    if (editorDetails) setEditorDetails(undefined);
  }

  function discard(_tab: FilePreviewTab) {
    finishVersionNote();
    requestId.current += 1;
    loading.current = false;
    const wasEditing = editing;
    session.cancel();
    setEditing(false);
    setLoadingEdit(false);
    setEditFailed(false);
    setSaveFailure(undefined);
    setVersionNotCreated(false);
    setDraft('');
    setEditorDetails(undefined);
    if (wasEditing)
      analytics.current?.emit('file_preview_edit_cancel', () => ({}));
  }

  async function start(
    tab: FilePreviewFileTab,
    initialAnnotation?: FilePreviewAnnotationTarget,
  ) {
    if (loading.current || pendingSave.current) return;
    const id = ++requestId.current;
    session.start(tab.editing);
    loading.current = true;
    setLoadingEdit(true);
    setEditFailed(false);
    setSaveFailure(undefined);
    setVersionNotCreated(false);
    let document: FilePreviewEditorDocument | undefined;
    try {
      if (tab.editing?.loadDocument) {
        document = await tab.editing.loadDocument(tab.source);
      } else {
        const content = tab.editing?.loadContent
          ? await tab.editing.loadContent(tab.source)
          : (tab.source.content ?? (await tab.source.file?.text()));
        if (content !== undefined) document = { content };
      }
    } catch {
      if (id === requestId.current) {
        session.cancel();
        setEditFailed(true);
      }
    }
    if (id !== requestId.current) return;
    loading.current = false;
    setLoadingEdit(false);
    if (document) {
      session.updateDraft(document.content);
      original.current = document.content.replace(/\r\n?/g, '\n');
      setDraft(document.content);
      setEditorDetails({
        annotations: document.annotations,
        readOnlySuffix: document.readOnlySuffix,
        initialAnnotation,
      });
      setEditing(true);
      analytics.current?.emit('file_preview_edit_start', () => ({}));
    } else {
      session.cancel();
    }
  }

  /** 保存草稿，成功返回 `true`，失败保留草稿并返回 `false`。 */
  async function save(tab: FilePreviewFileTab): Promise<boolean> {
    if (!editing || !tab.editing || pendingSave.current || noteRequest.current)
      return false;
    const capability = session.capability ?? tab.editing;
    const promptForVersionNote = capability.promptForVersionNote;
    const id = requestId.current;
    const note = promptForVersionNote
      ? await new Promise<string | undefined>((resolve) => {
          noteRequest.current = { key: activeTabKey, resolve };
          setVersionNoteKey(activeTabKey);
        })
      : undefined;
    if (
      (promptForVersionNote && note === undefined) ||
      id !== requestId.current
    )
      return false;
    pendingSave.current = true;
    setSaving(true);
    setSaveFailure(undefined);
    const operation = analytics.current && startOperation();
    if (operation)
      analytics.current?.emit('file_preview_save_submit', () => ({
        operation_id: operation.operation_id,
      }));
    const value = draft;
    let result: Awaited<ReturnType<typeof capability.save>>;
    try {
      result =
        note === undefined
          ? await capability.save(value)
          : await capability.save(value, note);
    } catch (error) {
      if (operation && id === requestId.current)
        analytics.current?.emit('file_preview_save_fail', () => ({
          ...operation.finish(),
          error_kind: errorKind(error),
        }));
      if (
        id === requestId.current &&
        !(error instanceof Error && error.name === 'AbortError')
      )
        setSaveFailure({ reason: error });
      return false;
    } finally {
      pendingSave.current = false;
      setSaving(false);
    }
    const current = id === requestId.current;
    if (operation && current)
      analytics.current?.emit('file_preview_save_success', () => ({
        ...operation.finish(),
        version_status:
          result?.warning === 'version-not-created' ? 'not-created' : 'unknown',
      }));
    if (current) {
      session.finish();
      setEditing(false);
      setDraft('');
      setEditorDetails(undefined);
      setVersionNotCreated(result?.warning === 'version-not-created');
    }
    if (current) capability.onSave?.(value);
    return current;
  }

  return {
    editing,
    // The editor also owns the loading and read-error bodies.
    showEditor: editing || loadingEdit || editFailed,
    dirty: editing && draft.replace(/\r\n?/g, '\n') !== original.current,
    loadingEdit,
    editFailed,
    saving,
    saveFailed: saveFailure !== undefined,
    saveFailure,
    versionNotCreated,
    versionNoteOpen: versionNoteKey === activeTabKey && editing,
    finishVersionNote,
    draft,
    initialAnnotation: editorDetails?.initialAnnotation,
    annotations: editorDetails?.annotations,
    readOnlySuffix: editorDetails?.readOnlySuffix,
    discard,
    start,
    save,
    updateDraft: (value: string) => {
      session.updateDraft(value);
      setDraft(value);
      setSaveFailure(undefined);
    },
  };
}
