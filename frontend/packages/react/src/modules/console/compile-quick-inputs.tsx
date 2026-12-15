import { useRef } from 'react';
import type { VikingBotQuickInput } from '../../components/viking-bot/capabilities.js';
import type { ConversationViewProps } from '../../components/viking-bot/types.js';
import { VikingBotIcon } from '../../icons/viking-bot-icons.js';
import { i18next } from '../../i18n/instance.js';
import { useI18nRevision } from '../../shared/locale-context.js';
import { getCompileQuickInputsCopy } from './copy/compile-quick-inputs.js';

// 旧预设按原文匹配，切换界面语言后仍可替换已保存的草稿。
const legacyPresets = new Set([
  '将选中目录中的文件整理成 Wiki。',
  '基于选中的目录生成日报，并设置定时更新',
  'Organize the files in the selected directory into a Wiki.',
  'Organize the files in the selected directory into a wiki.',
  'Generate a daily report from the selected directory and schedule updates',
  'Generate a daily report based on the selected directory and set up regular updates',
]);

function isLegacyPreset(draft: string): boolean {
  return (
    legacyPresets.has(draft) ||
    draft ===
      i18next.t(
        'organize_the_files_in_the_selected_directory_into_a_wiki_',
        '将选中目录中的文件整理成 Wiki。',
      ) ||
    draft ===
      i18next.t(
        'generate_a_daily_newspaper_based_on_the_selected_directory_and_set_up_regular_up',
        '基于选中的目录生成日报，并设置定时更新',
      )
  );
}

export function useCompileQuickInputProps({
  conversation,
  enabled,
  managedDraft,
  busy,
  setDraft,
  onSelect,
}: {
  conversation?: Partial<ConversationViewProps>;
  enabled: boolean;
  managedDraft: string;
  busy: boolean;
  setDraft: (value: string) => void;
  onSelect?: ConversationViewProps['onQuickInputSelect'];
}): Pick<
  ConversationViewProps,
  'quickInputs' | 'onQuickInputSelect' | 'onQuickInputUsed'
> {
  const previousPreset = useRef<string | undefined>(undefined);
  useI18nRevision();
  if (!enabled) return {};
  if (conversation?.quickInputs !== undefined)
    return {
      quickInputs: conversation.quickInputs,
      // Leave insertion to the editor unless the host explicitly replaces it.
      onQuickInputSelect: conversation.onQuickInputSelect,
      onQuickInputUsed: onSelect,
    };
  if (busy) return { quickInputs: [] };
  const copy = getCompileQuickInputsCopy().compileQuickInputs;
  const quickInputs: readonly VikingBotQuickInput[] = [
    {
      id: 'create-wiki',
      ...copy.createWiki,
      icon: (
        <VikingBotIcon
          name="book"
          width={14}
          height={14}
          viewBox="-0.833333 -2.357143 16 16"
          strokeWidth={8 / 7}
        />
      ),
    },
    {
      id: 'daily-report',
      ...copy.dailyReport,
      icon: <VikingBotIcon name="report" width={14} height={14} />,
    },
  ];
  return {
    quickInputs,
    onQuickInputSelect: (input) => {
      if (conversation?.onQuickInputSelect) {
        conversation.onQuickInputSelect(input);
      } else {
        const draft = conversation?.draft ?? managedDraft;
        if (
          draft !== input.prompt &&
          (!draft ||
            draft === previousPreset.current ||
            quickInputs.some(({ prompt }) => prompt === draft) ||
            isLegacyPreset(draft))
        ) {
          previousPreset.current = input.prompt;
          if (conversation?.draft === undefined) setDraft(input.prompt);
          conversation?.onDraftChange?.(input.prompt);
        }
      }
      onSelect?.(input);
    },
  };
}
