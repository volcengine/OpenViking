import { withMonitoring } from '../../shared/monitoring/with-monitoring.js';
import type { ScopeSwitcherProps } from './types.js';
import { LocaleProvider, useLocale } from '../../shared/locale-context.js';
import { getI18nLocale } from '../../i18n/instance.js';
export { ScopeSelector } from './scope-selector.js';
export { SCOPE_SWITCHER_SEARCH_THRESHOLD } from './types.js';
export type {
  ScopeSelectorBaseProps,
  ScopeSelectorFixedProps,
  ScopeSelectorProps,
  ScopeSelectorSelectableProps,
  ScopeSwitcherIdentity,
  ScopeSwitcherLabels,
  ScopeSwitcherOption,
  ScopeSelectorPanelSlotProps,
  ScopeSwitcherProps,
  ScopeSwitcherScrollMetrics,
  ScopeSwitcherSlots,
  ScopeSwitcherState,
  ScopeSwitcherTrigger,
} from './types.js';

/** Layout and language scope only; selectors own data and interaction state. */
function ScopeSwitcherView({
  locale: localeProp,
  children,
  className = '',
  ...props
}: ScopeSwitcherProps) {
  const locale = useLocale(localeProp);
  return (
    <LocaleProvider locale={locale}>
      <div
        lang={getI18nLocale()}
        {...props}
        className={`ov-scope-switcher ${className}`}
      >
        {children}
      </div>
    </LocaleProvider>
  );
}

/**
 * 组合多个独立层级。只切换一级可直接使用 ScopeSelector。
 * Groups adjacent selectors. Each child owns its selection.
 *
 * @example
 * ```tsx
 * import { ScopeSwitcher, ScopeSelector } from '@openviking/react/components/scope-switcher'
 * import '@openviking/react/components/scope-switcher/style.css'
 *
 * function Demo() {
 *   return <ScopeSwitcher><ScopeSelector trigger={{ label: 'Library' }} /><ScopeSelector trigger={{ label: 'Space' }} /></ScopeSwitcher>
 * }
 * ```
 */
export const ScopeSwitcher = withMonitoring(ScopeSwitcherView, 'ScopeSwitcher');
