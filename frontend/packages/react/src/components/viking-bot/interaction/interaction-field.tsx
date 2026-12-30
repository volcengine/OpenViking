import type { ReactNode } from 'react';
import { isRetainedFieldRenderer } from './field-renderer.js';
import { useViewActive } from '../../../shared/view-activity.js';
import { InteractionFormItem } from './interaction-form-item.js';
import type {
  VikingBotInteractionField,
  VikingBotInteractionControlSlotProps,
} from './field-types.js';

export function InteractionField<Value>({
  config,
  value,
  onChange,
  disabled,
  children,
  ...props
}: {
  config?: VikingBotInteractionField<Value>;
  value: Value;
  onChange: (value: Value) => void;
  disabled: boolean;
  id: string;
  label?: ReactNode;
  description?: ReactNode;
  error?: ReactNode;
  group?: boolean;
  children: (
    control: VikingBotInteractionControlSlotProps<Value>['controlProps'],
  ) => ReactNode;
}) {
  const active = useViewActive();
  return (
    <InteractionFormItem
      {...props}
      label={config?.label ?? props.label}
      description={config?.description ?? props.description}
    >
      {(controlProps) => {
        const Control = config?.slots?.control;
        if (!Control) return children(controlProps);
        const input = {
          value,
          onChange,
          disabled,
          error: props.error,
          controlProps,
        };
        // Built-in render functions close over the current draft. Keep their child mounted.
        const slot: unknown = Control;
        if (isRetainedFieldRenderer<Value>(slot)) return slot(input);
        return active ? <Control {...input} /> : null;
      }}
    </InteractionFormItem>
  );
}
