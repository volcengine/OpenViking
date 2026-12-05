import { getFileChangedDuringEdit } from './built-in-labels.js';
import { getWikiManualConflictError } from './wiki-manual-conflict-copy.js';
import { OV_PATHS } from '../../client/paths.js';
import type { OvClient, OvRequestOptions } from '../../client/types.js';
import type { FilePreviewEditing } from '../../components/file-preview/index.js';
import type { WikiConflict } from '../../components/wiki-dashboard/types.js';
import { isExperienceFile } from './experience-data.js';
import { isSystemUri } from '../../shared/resource-uri.js';
import { isSummaryUri } from './preview-policy.js';
import { readFileContent } from './fs-read-content.js';
import { parseWikiFileConflicts } from './wiki-conflicts.js';
import type { ReadDashboardHint } from './dashboard-resource.js';
import {
  prepareWikiManualConflictSave,
  WikiManualConflictSaveError,
} from './wiki-manual-conflict-save.js';

const EDITABLE_TEXT = /\.(?:md|json|jsonl|txt|yaml|yml)$/i;

export type WikiSaveStatus = 'saving' | 'success';
export type WikiSaveStatusHandler = (
  status?: WikiSaveStatus,
  indexingTaskId?: string,
) => void;

export type FileBrowserEditing = FilePreviewEditing & {
  selectConflict?: (record?: WikiConflict, snapshotContent?: string) => void;
};

/** Load the full file before editing; the preview can contain only its first page. */
export function createFileEditing(
  client: OvClient,
  uri: string,
  name: string,
  options: OvRequestOptions,
  onSave?: () => void,
  isWiki = false,
  onWikiSaveStatus?: WikiSaveStatusHandler,
  readHint?: ReadDashboardHint,
  onStaleDraft?: () => Error,
): FileBrowserEditing | undefined {
  if (
    !EDITABLE_TEXT.test(name) ||
    isSystemUri(uri) ||
    isSummaryUri(uri) ||
    isExperienceFile(uri)
  ) {
    return undefined;
  }
  let wiki = isWiki;
  let baseline: string | undefined;
  let wikiBaseline: string | undefined;
  let selectedConflict: WikiConflict | undefined;
  let selectedSnapshot: string | undefined;
  let sessionConflict: WikiConflict | undefined;
  let sessionVersion = 0;
  const normalize = (content: string) => content.replace(/\r\n?/g, '\n');
  const read = async () => {
    const hint = !wiki ? await readHint?.()?.catch(() => undefined) : undefined;
    const tagged = hint?.tags.includes('compile_target=true') ?? false;
    return readFileContent(
      client,
      uri,
      options,
      -1,
      wiki || tagged,
      hint ? () => Promise.resolve(hint) : undefined,
    );
  };
  const load = async () => {
    const version = ++sessionVersion;
    const conflict = selectedConflict;
    const snapshot = selectedSnapshot;
    sessionConflict = conflict;
    selectedConflict = undefined;
    selectedSnapshot = undefined;
    const result = await read();
    if (version !== sessionVersion)
      throw new DOMException('Edit cancelled', 'AbortError');
    if (conflict) {
      const parsed =
        result.wikiSource && parseWikiFileConflicts(result.wikiSource);
      const selected =
        parsed && parsed.status === 'available'
          ? parsed.records.find(({ id }) => id === conflict.id)
          : undefined;
      const identity = (record: WikiConflict) =>
        JSON.stringify({ ...record, location: undefined });
      if (
        snapshot === undefined ||
        result.wikiSource !== snapshot ||
        !selected ||
        selected.state !== 'unfixed' ||
        identity(selected) !== identity(conflict)
      ) {
        sessionConflict = undefined;
        throw onStaleDraft?.() ?? new Error(getFileChangedDuringEdit());
      }
    }
    wiki = result.wiki;
    baseline = normalize(result.content);
    wikiBaseline = result.wikiSource;
    return result;
  };
  return {
    selectConflict: (record, snapshotContent) => {
      selectedConflict = record && { ...record };
      selectedSnapshot = record ? snapshotContent : undefined;
    },
    loadContent: async () => (await load()).content,
    loadDocument: async () => {
      const { content, wikiSource } = await load();
      const conflicts = wikiSource && parseWikiFileConflicts(wikiSource);
      const annotations =
        conflicts && conflicts.status === 'available'
          ? conflicts.records
              .filter(({ state }) => state === 'unfixed')
              .map(({ matchText, description }) => ({
                matchText,
                description,
              }))
          : undefined;
      return { content, annotations };
    },
    save: async (content) => {
      options.signal?.throwIfAborted();
      const conflict = sessionConflict;
      const version = sessionVersion;
      if (conflict) {
        const current = await read();
        options.signal?.throwIfAborted();
        if (version !== sessionVersion)
          throw new DOMException('Edit cancelled', 'AbortError');
        if (!wikiBaseline || current.wikiSource !== wikiBaseline)
          throw onStaleDraft?.() ?? new Error(getFileChangedDuringEdit());
        try {
          content = prepareWikiManualConflictSave(
            wikiBaseline,
            content,
            conflict.id,
          );
        } catch (error) {
          if (!(error instanceof WikiManualConflictSaveError)) throw error;
          throw new Error(getWikiManualConflictError(error.code), {
            cause: error,
          });
        }
      }
      if (!wiki) {
        const current = await read();
        const latest = normalize(current.content);
        options.signal?.throwIfAborted();
        if (latest === normalize(content)) {
          return;
        }
        if (latest !== baseline || current.wiki) {
          throw onStaleDraft?.() ?? new Error(getFileChangedDuringEdit());
        }
      }
      const notify = wiki ? onWikiSaveStatus : undefined;
      notify?.('saving');
      let indexingTaskId: string | undefined;
      try {
        const result = await client.request<{
          task_id?: string;
          semantic_status?: string;
          vector_status?: string;
        }>({
          method: 'POST',
          path: OV_PATHS.contentWrite,
          body: {
            uri,
            content,
            mode: 'replace',
            // The native write contract preserves and updates Wiki conflict history.
            ...(wiki ? { resolve_conflicts: true, use_snapshot: true } : {}),
          },
          options,
        });
        options.signal?.throwIfAborted();
        if (
          wiki &&
          (result?.semantic_status === 'queued' ||
            result?.vector_status === 'queued') &&
          typeof result.task_id === 'string'
        ) {
          indexingTaskId = result.task_id;
        }
      } catch (error) {
        notify?.();
        throw error;
      }
      notify?.('success', indexingTaskId);
      selectedConflict = undefined;
      selectedSnapshot = undefined;
      sessionConflict = undefined;
    },
    onSave,
    onCancel: () => {
      sessionVersion++;
      selectedConflict = undefined;
      selectedSnapshot = undefined;
      sessionConflict = undefined;
    },
  };
}
