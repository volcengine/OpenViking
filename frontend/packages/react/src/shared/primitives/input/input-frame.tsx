import type { Ref } from 'react';
import { type HTMLAttributes } from 'react';

/** Shared visual shell for text inputs and rich selection controls. */
export const InputFrame = function InputFrame({
  ref,
  size = 'default',
  disabled,
  className,
  ...props
}: HTMLAttributes<HTMLSpanElement> & {
  size?: 'mini' | 'small' | 'default' | 'large';
  disabled?: boolean;
} & { ref?: Ref<HTMLSpanElement> }) {
  return (
    <span
      {...props}
      ref={ref}
      className={[
        'ov-input',
        `ov-input--${size}`,
        disabled && 'ov-input--disabled',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    />
  );
};
