import { useExposure } from '../../shared/analytics/use-exposure.js';
import { useCallback, useRef, useState, type RefObject } from 'react';
import { ScopedModal } from '../../shared/feedback/scoped-modal.js';

import { PreviewHistory } from './preview-history.js';
import { PreviewCompileConfig } from './preview-compile-config.js';
import type { FileBrowserPreviewSlots } from './preview-types.js';
import { PreviewPackImport } from './preview-pack-import.js';
import type {
  CanEditCompileSkill,
  PreviewWorkflowProps,
  RenderCompileSourcePicker,
} from './preview-workflow-types.js';
import type { ResolvedLabels } from './file-browser-labels.js';

export function FileBrowserNativeDialog({
  kind,
  text,
  triggerRef,
  canWrite,
  canEditCompileSkill,
  renderCompileSourcePicker,
  renderCompileConfiguration,
  versioned,
  showContent,
  directory,
  onSelectPackFile,
  packConfirmationPending,
  ...props
}: Omit<PreviewWorkflowProps, 'text' | 'onUpdated'> & {
  kind: 'history' | 'importPack' | 'configure';
  text: ResolvedLabels;
  triggerRef: RefObject<HTMLElement | null>;
  canWrite: boolean;
  canEditCompileSkill?: CanEditCompileSkill;
  renderCompileSourcePicker?: RenderCompileSourcePicker;
  renderCompileConfiguration?: FileBrowserPreviewSlots['compileConfiguration'];
  versioned: boolean;
  showContent: boolean;
  directory: boolean;
  onSelectPackFile?: (_file: File) => void;
  packConfirmationPending?: boolean;
  onUpdated?: () => void;
}) {
  const editor = useRef({ editing: false, saving: false });
  const [isEditingOrSaving, setEditingOrSaving] = useState(false);
  const onEditingChange = useCallback((editing: boolean) => {
    editor.current.editing = editing;
    setEditingOrSaving(editing || editor.current.saving);
  }, []);
  const onBusyChange = useCallback((saving: boolean) => {
    editor.current.saving = saving;
    setEditingOrSaving(editor.current.editing || saving);
  }, []);
  const close = () => {
    if (!editor.current.editing && !editor.current.saving) props.onClose?.();
  };
  const exposure = useExposure(
    kind === 'history'
      ? 'file_browser_history_dialog_show'
      : kind === 'configure'
        ? 'file_browser_compile_config_dialog_show'
        : 'file_browser_pack_import_dialog_show',
  );
  const title = kind === 'configure' ? text.workflow.configure : text[kind];
  const common = {
    ...props,
    onUpdated: props.onUpdated ?? (() => undefined),
    text: text.workflow,
  };
  return (
    <ScopedModal
      open
      title={title}

      triggerRef={triggerRef}
      onClose={
        kind === 'configure'
          ? isEditingOrSaving
            ? undefined
            : close
          : props.onClose
      }
      className={
        kind === 'history'
          ? 'ov-file-browser-workflow ov-file-history'
          : 'ov-file-browser-workflow'
      }
    >
      <h2
        ref={exposure}
        className={kind === 'history' ? 'ov-file-history__heading' : undefined}
      >
        {title}
      </h2>
      {kind === 'history' ? null : (
        <p className="ov-file-browser-workflow__uri">{props.uri}</p>
      )}
      {kind === 'history' ? (
        <PreviewHistory
          {...common}
          versioned={versioned}
          showContent={showContent}
          canWrite={canWrite}
          directory={directory}
          loadingText={text.loading}
          retryText={text.retry}
        />
      ) : kind === 'importPack' ? (
        <PreviewPackImport
          {...common}
          canWrite={canWrite}
          onSelectPackFile={onSelectPackFile}
          packConfirmationPending={packConfirmationPending}
        />
      ) : (
        <PreviewCompileConfig
          {...common}
          canWrite={canWrite}
          canEditCompileSkill={canEditCompileSkill}
          renderCompileSourcePicker={renderCompileSourcePicker}
          renderCompileConfiguration={renderCompileConfiguration}
          onEditingChange={onEditingChange}
          onBusyChange={onBusyChange}
          isEditingOrSaving={isEditingOrSaving}
          loadingText={text.loading}
          retryText={text.retry}
        />
      )}
    </ScopedModal>
  );
}
