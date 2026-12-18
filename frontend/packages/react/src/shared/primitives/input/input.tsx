/**
 * Adapted from Arco Design Input (MIT), commit 4e087a0fe7d5ae2f222fbce4a9518ba047b01772.
 * https://github.com/arco-design/arco-design/tree/4e087a0fe7d5ae2f222fbce4a9518ba047b01772/components/Input
 * Copyright (c) 2021 Bytedance, Inc. and its affiliates. See LICENSE.arco-design.
 * Native value/events/ref and affixes only. No password toggles, groups, clear buttons,
 * word counters, auto-width/auto-size, value truncation or ConfigProvider.
 * Visual rules come from the console's theme-ve-o-aml-design@0.0.36 skin.
 */
import type { Ref } from 'react';
import {
  type InputHTMLAttributes,
  type ReactNode,
  type TextareaHTMLAttributes,
} from 'react';
import { InputFrame } from './input-frame.js';

export interface InputProps extends Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'size' | 'prefix' | 'type'
> {
  type?:
    | 'text'
    | 'search'
    | 'email'
    | 'url'
    | 'tel'
    | 'password'
    | 'number'
    | 'time';
  size?: 'mini' | 'small' | 'default' | 'large';
  prefix?: ReactNode;
  suffix?: ReactNode;
  /** Set false when the suffix contains an interactive control. */
  suffixAriaHidden?: boolean;
}

export const Input = function Input({
  ref,
  size = 'default',
  prefix,
  suffix,
  suffixAriaHidden = true,
  className,
  style,
  disabled,
  ...rest
}: InputProps & { ref?: Ref<HTMLInputElement> }) {
  return (
    <InputFrame
      role="presentation"
      size={size}
      disabled={disabled}
      className={className}
      style={style}
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget.querySelector('input'))
          event.preventDefault();
      }}
      onClick={(event) => {
        const input = event.currentTarget.querySelector('input');
        if (!disabled && !event.defaultPrevented && event.target !== input)
          input?.focus();
      }}
    >
      {prefix != null ? (
        <span className="ov-input__affix" aria-hidden="true">
          {prefix}
        </span>
      ) : null}
      <input
        {...rest}
        ref={ref}
        disabled={disabled}
        className="ov-input__element"
      />
      {suffix != null ? (
        <span
          className="ov-input__affix"
          aria-hidden={suffixAriaHidden || undefined}
        >
          {suffix}
        </span>
      ) : null}
    </InputFrame>
  );
};

export const TextArea = function TextArea({
  ref,
  className,
  ...rest
}: TextareaHTMLAttributes<HTMLTextAreaElement> & {
  ref?: Ref<HTMLTextAreaElement>;
}) {
  return (
    <textarea
      {...rest}
      ref={ref}
      className={['ov-textarea', className].filter(Boolean).join(' ')}
    />
  );
};
