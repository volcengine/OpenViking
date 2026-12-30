import { Input } from '@arco-design/web-react';
import { i18next } from '../../../i18n/instance.js';
import { useLayoutEffect, useRef, type ReactNode } from 'react';

import type { VikingBotInteractionControlSlotProps } from '../../../components/viking-bot/interaction/field-types.js';
import { useI18nRevision } from '../../../shared/locale-context.js';

/** The console keeps help in the control's tooltip and sizes instructions to 3–8 rows. */
export function CompileTextField({
  field,
  question,
  description,
  multiline,
}: {
  field: VikingBotInteractionControlSlotProps<string>;
  question: string;
  description?: ReactNode;
  multiline: boolean;
}) {
  useI18nRevision();
  const textarea = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const control = textarea.current;
    if (!control) return;
    const resize = () => {
      const style = getComputedStyle(control);
      const lineHeight = Number.parseFloat(style.lineHeight);
      if (!Number.isFinite(lineHeight)) return;
      const padding =
        Number.parseFloat(style.paddingTop) +
        Number.parseFloat(style.paddingBottom);
      const border =
        Number.parseFloat(style.borderTopWidth) +
        Number.parseFloat(style.borderBottomWidth);
      control.style.height = 'auto';
      const height = Math.max(
        lineHeight * 3 + padding + border,
        Math.min(
          control.scrollHeight + border,
          lineHeight * 8 + padding + border,
        ),
      );
      control.style.height = `${height}px`;
      control.style.overflowY =
        control.scrollHeight + border > height ? 'auto' : 'hidden';
    };
    resize();
    const observer =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(resize);
    observer?.observe(control);
    return () => observer?.disconnect();
  }, [field.value, multiline]);
  const props = {
    ...field.controlProps,
    name: 'answer',
    value: field.value,
    disabled: field.disabled,
    title: typeof description === 'string' ? description : undefined,
    placeholder: multiline
      ? i18next.t(
          'console_compile_instructions_placeholder',
          '请输入本次编译的补充说明',
        )
      : question,
    onChange: (value: string) => field.onChange(value),
  };
  return multiline ? (
    <Input.TextArea
      {...props}
      ref={(control) => {
        textarea.current = control?.dom ?? null;
      }}
      rows={3}
    />
  ) : (
    <Input {...props} style={{ height: 36 }} required />
  );
}
