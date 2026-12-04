import { Form } from '@arco-design/web-react';
import type { ReactNode } from 'react';

interface FormFieldControlProps {
  id: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: true;
}

/** Field presentation only; values, validation and error clearing belong to the caller. */
export function InteractionFormItem({
  id,
  label,
  description,
  error,
  invalid = Boolean(error),
  group = false,
  children,
}: {
  id: string;
  label?: ReactNode;
  description?: ReactNode;
  error?: ReactNode;
  invalid?: boolean;
  group?: boolean;
  children: (control: FormFieldControlProps) => ReactNode;
}) {
  const describedBy =
    [description ? `${id}-description` : '', invalid ? `${id}-error` : '']
      .filter(Boolean)
      .join(' ') || undefined;
  const labelContent =
    label == null ? undefined : <span id={`${id}-label`}>{label}</span>;
  return (
    <Form.Item
      layout="vertical"
      className="ov-interaction-field"
      label={labelContent}
      validateStatus={invalid ? 'error' : undefined}
      help={
        invalid ? (
          <span id={`${id}-error`} role="alert">
            {error}
          </span>
        ) : undefined
      }
      extra={
        description ? (
          <span id={`${id}-description`}>{description}</span>
        ) : undefined
      }
    >
      <div
        role={group ? 'group' : undefined}
        aria-labelledby={group && label != null ? `${id}-label` : undefined}
      >
        {children({
          id,
          'aria-labelledby': label != null ? `${id}-label` : undefined,
          'aria-describedby': describedBy,
          'aria-invalid': invalid || undefined,
        })}
      </div>
    </Form.Item>
  );
}
