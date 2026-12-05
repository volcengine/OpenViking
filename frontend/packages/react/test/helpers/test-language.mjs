import { initI18n } from '@openviking/react/i18n';
import { initI18n as initInternalI18n } from './internal-i18n.mjs';

// The shared behavior fixtures use English copy. Locale-specific tests set
// their own language and exercise the package defaults independently.
await initI18n('en');
await initInternalI18n('en');
