export type StudioUiVersion = 'legacy' | 'next'

export const DEFAULT_NEXT_UI_PREFIX = 'next'

const SHARED_EXACT_ROUTES = new Set([
  '/',
  '/home',
  '/filesystem',
  '/sessions',
  '/tasks',
  '/settings',
  '/onboarding',
  '/retrieval',
  '/memories',
  '/skills',
  '/watches',
  '/directory',
  '/monitoring',
  '/request-logs',
  '/permissions',
  '/vikingbot',
  '/agent-experience',
  '/arranger',
  '/compile',
  '/compile/new',
  '/connections/new',
  '/connections/user-key',
  '/admin',
  '/admin/settings',
  '/admin/configuration',
  '/admin/configuration/server',
  '/admin/connections/new',
  '/admin/users',
  '/admin/users/groups',
  '/admin/users/memory-templates',
  '/admin/users/permissions',
  '/admin/vikingbot',
  '/admin/gateway',
  '/admin/agent-evolution',
  '/playground',
  '/config',
])

const SHARED_PREFIX_ROUTES = [
  '/sessions/',
  '/vikingbot/',
  '/agent-experience/',
  '/compile/',
  '/connections/',
  '/admin/users/',
  '/admin/gateway/',
  '/admin/configuration/',
  '/admin/connections/',
]

function readConfiguredBaseUrl(): string {
  return import.meta.env.BASE_URL || '/'
}

function readConfiguredNextPrefix(): string | undefined {
  const env = import.meta.env as Record<string, string | boolean | undefined>
  const value = env.VITE_STUDIO_NEXT_PREFIX
  return typeof value === 'string' ? value : undefined
}

/**
 * Normalizes Vite's configured `BASE_URL` into a deployment mount prefix
 * without a trailing slash (`''` for root `'/'`, `'/studio'` for `'/studio/'`).
 */
export function getDeployBasePath(
  baseUrl: string = readConfiguredBaseUrl(),
): string {
  const trimmed = baseUrl.trim()
  if (!trimmed || trimmed === '/' || trimmed === './') {
    return ''
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const pathname = new URL(trimmed).pathname.replace(/\/+$/, '')
      return pathname === '/' ? '' : pathname
    } catch {
      return ''
    }
  }

  const withLeadingSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  return withLeadingSlash.replace(/\/+$/, '')
}

/**
 * Returns the configurable path segment under the deployment base that serves
 * the new Studio UI (defaults to `'next'`).
 */
export function getNextUiPrefixSegment(
  rawPrefix: string | undefined = readConfiguredNextPrefix(),
): string {
  const cleaned = (rawPrefix ?? '')
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/{2,}/g, '/')
  return cleaned || DEFAULT_NEXT_UI_PREFIX
}

/**
 * Router `basepath` for the default (legacy) Studio UI.
 */
export function getLegacyRouterBasePath(
  baseUrl: string = readConfiguredBaseUrl(),
): string {
  return getDeployBasePath(baseUrl) || '/'
}

/**
 * Router `basepath` for the prefixed new Studio UI (e.g. `'/next'` when
 * deployed at `'/'`, or `'/studio/next'` when deployed at `'/studio/'`).
 */
export function getNextRouterBasePath(
  baseUrl: string = readConfiguredBaseUrl(),
  nextPrefix: string | undefined = readConfiguredNextPrefix(),
): string {
  const deployBase = getDeployBasePath(baseUrl)
  const segment = getNextUiPrefixSegment(nextPrefix)
  return `${deployBase}/${segment}`
}

/**
 * Determines whether a browser pathname belongs to the prefixed new Studio UI
 * under the current build configuration.
 */
export function isNextUiPathname(
  pathname: string,
  baseUrl: string = readConfiguredBaseUrl(),
  nextPrefix: string | undefined = readConfiguredNextPrefix(),
): boolean {
  const nextBase = getNextRouterBasePath(baseUrl, nextPrefix)
  return pathname === nextBase || pathname.startsWith(`${nextBase}/`)
}

function stripLeadingBase(pathname: string, base: string): string | null {
  if (!base) {
    return pathname.startsWith('/') ? pathname : `/${pathname}`
  }
  if (pathname === base) {
    return '/'
  }
  if (pathname.startsWith(`${base}/`)) {
    return pathname.slice(base.length) || '/'
  }
  return null
}

/**
 * Computes the destination pathname when switching between legacy and new UIs,
 * preserving shared routes and falling back safely to the target UI root.
 *
 * Intentionally drops `search` and `hash` because query parameter schemas
 * differ between the classic and redesigned UIs on routes such as `/filesystem`.
 */
export function resolveStudioSwitchTarget(
  targetVersion: StudioUiVersion,
  currentPathname: string,
  baseUrl: string = readConfiguredBaseUrl(),
  nextPrefix: string | undefined = readConfiguredNextPrefix(),
): string {
  const deployBase = getDeployBasePath(baseUrl)
  const nextBase = getNextRouterBasePath(baseUrl, nextPrefix)

  const subpath =
    stripLeadingBase(currentPathname, nextBase) ??
    stripLeadingBase(currentPathname, deployBase) ??
    '/'

  const normalized =
    subpath.length > 1 ? subpath.replace(/\/+$/, '') : subpath || '/'

  const isSharedRoute =
    SHARED_EXACT_ROUTES.has(normalized) ||
    SHARED_PREFIX_ROUTES.some((prefix) => normalized.startsWith(prefix))

  const targetBase = targetVersion === 'next' ? nextBase : deployBase

  if (isSharedRoute && normalized !== '/') {
    return `${targetBase}${normalized}`
  }

  return targetBase ? `${targetBase}/` : '/'
}

/**
 * Navigates via a full page load so each UI bundle loads with isolated CSS
 * while sharing same-origin storage and credentials.
 */
export function switchStudioUiVersion(
  targetVersion: StudioUiVersion,
  currentPathname: string = typeof window !== 'undefined'
    ? window.location.pathname
    : '/',
  navigate: (url: string) => void = (url) => {
    window.location.assign(url)
  },
  baseUrl: string = readConfiguredBaseUrl(),
  nextPrefix: string | undefined = readConfiguredNextPrefix(),
): string {
  const targetUrl = resolveStudioSwitchTarget(
    targetVersion,
    currentPathname,
    baseUrl,
    nextPrefix,
  )
  navigate(targetUrl)
  return targetUrl
}
