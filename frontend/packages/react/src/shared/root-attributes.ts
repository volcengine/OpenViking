import type { AriaAttributes, HTMLAttributes } from 'react';

/** Pass through layout, accessibility and focus attributes on the root element.
 * 业务操作使用自己的回调，不由根节点的表单事件代替。 */
export type RootAttributes = Pick<
  HTMLAttributes<HTMLDivElement>,
  | keyof AriaAttributes
  | 'id'
  | 'className'
  | 'style'
  | 'role'
  | 'tabIndex'
  | 'dir'
  | 'lang'
  | 'hidden'
  | 'onFocus'
  | 'onBlur'
  | 'onKeyDown'
  | 'onKeyDownCapture'
>;

/** Only declared root attributes may reach the DOM, even for untyped spread props. */
export function pickRootAttributes(attributes: RootAttributes): RootAttributes {
  return Object.fromEntries(
    Object.entries(attributes).filter(
      ([key]) =>
        key.startsWith('aria-') ||
        key.startsWith('data-') ||
        [
          'className',
          'style',
          'id',
          'role',
          'lang',
          'tabIndex',
          'dir',
          'hidden',
          'onFocus',
          'onBlur',
          'onKeyDown',
          'onKeyDownCapture',
        ].includes(key),
    ),
  );
}
