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
  ScopeSwitcherActions,
  ScopeSwitcherData,
  ScopeSwitcherIdentity,
  ScopeSwitcherLabels,
  ScopeSwitcherOption,
  ScopeSwitcherPanelContent,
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
  nowrap = false,
  ...props
}: ScopeSwitcherProps) {
  const locale = useLocale(localeProp);
  return (
    <LocaleProvider locale={locale}>
      <div
        lang={getI18nLocale()}
        {...props}
        className={`ov-scope-switcher${nowrap ? ' ov-scope-switcher--nowrap' : ''} ${className}`}
      >
        {children}
      </div>
    </LocaleProvider>
  );
}

export const ScopeSwitcher = withMonitoring(ScopeSwitcherView, 'ScopeSwitcher');
