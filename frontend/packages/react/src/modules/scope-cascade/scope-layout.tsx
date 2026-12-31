import { withMonitoring } from '../../shared/monitoring/with-monitoring.js';
import type { RootAttributes } from '../../shared/root-attributes.js';
import type { ReactNode } from 'react';
import { useLocale } from '../../shared/locale-context.js';
/** Layout and language scope only; selectors own data and interaction state. */
function ScopeSwitcherView({
  children,
  className = '',
  ...props
}: RootAttributes & { children?: ReactNode }) {
  const locale = useLocale();
  return (
    <div lang={locale} {...props} className={`ov-scope-switcher ${className}`}>
      {children}
    </div>
  );
}

export const ScopeSwitcher = withMonitoring(ScopeSwitcherView, 'ScopeSwitcher');
