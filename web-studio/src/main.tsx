import { isNextUiPathname } from '#/shared/lib/studio-ui-version'

const pathname = typeof window !== 'undefined' ? window.location.pathname : '/'

if (isNextUiPathname(pathname)) {
  void import('./next-entry')
} else {
  void import('#legacy/main')
}
