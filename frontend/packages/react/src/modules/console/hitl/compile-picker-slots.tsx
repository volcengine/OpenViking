import { Button } from '@arco-design/web-react';
import { cloneElement, type ReactElement } from 'react';
import AddIcon from '../../../../../icons/svg/viking-bot/add.svg?react';
import { TargetPickerActions } from './target-picker-create.js';
import type { CompilePickerProps } from './picker-types.js';

export function compilePickerSlots({
  mode,
  slots,
  editSkill,
  addSkillLabel,
  createLabel,
  canCreate,
  create,
  disableConfirm,
  loading,
}: Pick<CompilePickerProps, 'mode' | 'slots'> & {
  editSkill?: () => void;
  addSkillLabel: string;
  createLabel: string;
  canCreate: boolean;
  create: () => void;
  disableConfirm: boolean;
  loading?: boolean;
}): CompilePickerProps['slots'] {
  if (mode === 'skill' && editSkill) {
    return {
      ...slots,
      footerStart: (
        <Button
          type="outline"
          className="ov-viking-bot__add-skill ov-inline-button"
          icon={<AddIcon width={16} height={16} />}
          onClick={editSkill}
        >
          {addSkillLabel}
        </Button>
      ),
    };
  }
  if (mode === 'target') {
    return {
      ...slots,
      footerStart: (
        <TargetPickerActions
          label={createLabel}
          disabled={!canCreate}
          onCreate={create}
        />
      ),
    };
  }
  return {
    ...slots,
    confirm:
      slots?.confirm ??
      (disableConfirm
        ? ({ button }) =>
            cloneElement(button as ReactElement<{ disabled?: boolean }>, {
              disabled: loading,
            })
        : undefined),
  };
}
