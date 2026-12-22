import { Input, Button } from '@arco-design/web-react';
import { resolveCompileScheduleWeekday } from '../../client/compile-schedule.js';
import { useMessage } from '../../shared/feedback/use-message.js';
import { PreviewLoading, PreviewMutationError } from './preview-query-state.js';
import { useRef, useState } from 'react';
import { updateCompileConfig } from './preview-native.js';
import { PreviewCompileSelection } from './preview-compile-picker.js';
import { ScopedModal } from '../../shared/feedback/scoped-modal.js';

import { usePreviewMutation } from './use-preview-mutation.js';
import {
  type CompileScheduleDraft,
  compileScheduleFields,
  PreviewCompileSchedule,
} from './preview-compile-schedule.js';
import type { CompileField } from './preview-compile-config.js';
import type {
  CompileConfig,
  PreviewWorkflowProps,
  RenderCompileSourcePicker,
} from './preview-workflow-types.js';

export function PreviewCompileEdit({
  initial,
  compileName,
  field,
  onCancel,
  onSaved,
  ...props
}: PreviewWorkflowProps & {
  canWrite: boolean;
  initial: CompileConfig;
  compileName?: string;
  renderCompileSourcePicker?: RenderCompileSourcePicker;
  loadingText: string;
  field: CompileField;
  onCancel: () => void;
  onSaved: (_value: CompileConfig) => void;
}) {
  const { text } = props;
  const [showMessage, toastHolder, clearMessages] = useMessage();
  const initialSchedule = initial.auto_update ? initial.update_schedule : null;
  const [schedule, setSchedule] = useState<CompileScheduleDraft>({
    mode: initialSchedule?.frequency ?? 'none',
    time: initialSchedule
      ? `${String(initialSchedule.hour).padStart(2, '0')}:${String(initialSchedule.minute).padStart(2, '0')}`
      : '',
    weekday:
      initialSchedule?.frequency === 'weekly'
        ? resolveCompileScheduleWeekday(initialSchedule.weekday)
        : undefined,
  });
  const [invalidWeekday, setInvalidWeekday] = useState(false);
  const [instruction, setInstruction] = useState(initial.instruction ?? '');
  const anchor = useRef<HTMLElement>(null);
  const mutation = usePreviewMutation(props.uri, props.requestOptions);
  const save = async (
    uris: readonly string[] = [],
    fallbackSkillUri?: string,
  ) => {
    if (!props.canWrite || mutation.pending) return;
    const next = { ...initial, compile_name: compileName };
    if (field === 'from') {
      next.from = [...uris];
      if (!next.skill.trim() && fallbackSkillUri?.trim()) {
        next.skill = fallbackSkillUri.trim().replace(/\/SKILL\.md$/, '');
      }
    } else if (field === 'skill') {
      next.skill = (uris[0] ?? '').replace(/\/SKILL\.md$/, '');
    } else if (field === 'instruction') {
      next.instruction = instruction.trim() || null;
    } else {
      Object.assign(next, compileScheduleFields(schedule));
    }
    if (!next.from.length || !next.skill.trim()) {
      showMessage('warning', {
        id: 'compile-validation',
        content: !next.from.length ? text.sourcesRequired : text.skillRequired,
      });
      return;
    }
    clearMessages();
    await mutation.run(
      (api, options) => updateCompileConfig(api, options, next),
      () => onSaved(next),
      'file_browser_compile_config_save',
    );
  };
  const title =
    field === 'from'
      ? text.selectSources
      : field === 'skill'
        ? text.selectSkill
        : field === 'instruction'
          ? text.instruction
          : text.editSchedule;
  const error = (
    <PreviewMutationError
      error={mutation.error}
      title={text.failureTitle(text.save)}
    />
  );
  const loadingFallback = <PreviewLoading label={props.loadingText} />;
  return (
    <>
      {' '}
      {toastHolder}{' '}
      {field === 'update_schedule' || field === 'instruction' ? (
        <ScopedModal
          open
          title={title}

          className="ov-file-browser-workflow ov-compile-config"
          triggerRef={anchor}
          onClose={mutation.pending ? undefined : onCancel}
        >
          <h2>{title}</h2>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (
                field === 'update_schedule' &&
                schedule.mode === 'weekly' &&
                !schedule.weekday
              ) {
                setInvalidWeekday(true);
                return;
              }
              void save();
            }}
          >
            {field === 'instruction' ? (
              <Input.TextArea
                className="ov-compile-config__instruction"
                aria-label={text.instruction}
                data-autofocus
                value={instruction}
                rows={4}
                disabled={mutation.pending}
                onChange={(value) => {
                  setInstruction(value);
                  mutation.reset();
                }}
              />
            ) : (
              <fieldset disabled={mutation.pending}>
                <legend className="ov-compile-config__legend">
                  {text.schedule}
                </legend>
                <PreviewCompileSchedule
                  value={schedule}
                  disabled={mutation.pending}
                  invalid={invalidWeekday}
                  text={text}
                  locale={props.locale}
                  onChange={(value) => {
                    setSchedule(value);
                    setInvalidWeekday(false);
                    mutation.reset();
                  }}
                />
              </fieldset>
            )}
            {error}
            <div className="ov-file-browser-workflow__actions">
              <Button disabled={mutation.pending} onClick={onCancel}>
                {text.cancel}
              </Button>
              <Button
                type="primary"
                htmlType="submit"
                loading={mutation.pending}
              >
                {text.save}
              </Button>
            </div>
          </form>
        </ScopedModal>
      ) : (
        <PreviewCompileSelection
          open
          config={initial}
          compileName={compileName}
          renderSourcePicker={props.renderCompileSourcePicker}
          onResetError={mutation.reset}
          slots={{ loadingFallback }}
          title={title}
          field={field}
          requestOptions={props.requestOptions}
          error={error}
          confirming={mutation.pending}
          onCancel={onCancel}
          onConfirm={save}
        />
      )}
    </>
  );
}
