import {
  DEFAULT_NEXT_UI_PREFIX,
  getDeployBasePath,
  getLegacyRouterBasePath,
  getNextRouterBasePath,
  getNextUiPrefixSegment,
  isNextUiPathname,
  resolveStudioSwitchTarget,
  switchStudioUiVersion,
} from '#/shared/lib/studio-ui-version'
import { describe, expect, it, vi } from 'vitest'

describe('studio-ui-version dynamic base & prefix routing', () => {
  it('normalizes configured deployment base paths without hardcoding /studio', () => {
    expect(getDeployBasePath('/')).toBe('')
    expect(getDeployBasePath('./')).toBe('')
    expect(getDeployBasePath('')).toBe('')
    expect(getDeployBasePath('/studio/')).toBe('/studio')
    expect(getDeployBasePath('/studio')).toBe('/studio')
    expect(getDeployBasePath('custom/sub/')).toBe('/custom/sub')
    expect(getDeployBasePath('https://cdn.example.com/studio/')).toBe('/studio')
    expect(getDeployBasePath('https://cdn.example.com/')).toBe('')
  })

  it('normalizes configurable next UI prefix segments', () => {
    expect(getNextUiPrefixSegment(undefined)).toBe(DEFAULT_NEXT_UI_PREFIX)
    expect(getNextUiPrefixSegment('')).toBe('next')
    expect(getNextUiPrefixSegment('///')).toBe('next')
    expect(getNextUiPrefixSegment('/v2/')).toBe('v2')
    expect(getNextUiPrefixSegment('preview//next/')).toBe('preview/next')
  })

  it('computes legacy and next router basepaths relative to BASE_URL', () => {
    expect(getLegacyRouterBasePath('/')).toBe('/')
    expect(getNextRouterBasePath('/')).toBe('/next')

    expect(getLegacyRouterBasePath('/studio/')).toBe('/studio')
    expect(getNextRouterBasePath('/studio/')).toBe('/studio/next')

    expect(getLegacyRouterBasePath('/console/')).toBe('/console')
    expect(getNextRouterBasePath('/console/', 'v2')).toBe('/console/v2')
  })

  it('classifies legacy vs next pathnames accurately without prefix collisions', () => {
    // Root deployment (base = "/")
    expect(isNextUiPathname('/', '/')).toBe(false)
    expect(isNextUiPathname('/filesystem', '/')).toBe(false)
    expect(isNextUiPathname('/next-step', '/')).toBe(false)
    expect(isNextUiPathname('/oauth/consent', '/')).toBe(false)
    expect(isNextUiPathname('/next', '/')).toBe(true)
    expect(isNextUiPathname('/next/', '/')).toBe(true)
    expect(isNextUiPathname('/next/filesystem', '/')).toBe(true)

    // Subpath deployment (base = "/studio/")
    expect(isNextUiPathname('/studio', '/studio/')).toBe(false)
    expect(isNextUiPathname('/studio/', '/studio/')).toBe(false)
    expect(isNextUiPathname('/studio/filesystem', '/studio/')).toBe(false)
    expect(isNextUiPathname('/studio/next-step', '/studio/')).toBe(false)
    expect(isNextUiPathname('/studio/next', '/studio/')).toBe(true)
    expect(isNextUiPathname('/studio/next/', '/studio/')).toBe(true)
    expect(isNextUiPathname('/studio/next/admin/users', '/studio/')).toBe(true)

    // Custom prefix
    expect(isNextUiPathname('/studio/v2/home', '/studio/', 'v2')).toBe(true)
    expect(isNextUiPathname('/studio/next/home', '/studio/', 'v2')).toBe(false)
  })

  it('resolves bidirectional switch targets under root base "/"', () => {
    expect(resolveStudioSwitchTarget('next', '/', '/')).toBe('/next/')
    expect(resolveStudioSwitchTarget('next', '/filesystem', '/')).toBe(
      '/next/filesystem',
    )
    expect(resolveStudioSwitchTarget('next', '/admin/users/groups', '/')).toBe(
      '/next/admin/users/groups',
    )
    expect(resolveStudioSwitchTarget('next', '/playground', '/')).toBe(
      '/next/playground',
    )
    expect(resolveStudioSwitchTarget('next', '/config', '/')).toBe(
      '/next/config',
    )
    expect(
      resolveStudioSwitchTarget('legacy', '/next/admin/permissions', '/'),
    ).toBe('/')
    expect(resolveStudioSwitchTarget('legacy', '/next/', '/')).toBe('/')
    expect(resolveStudioSwitchTarget('legacy', '/next', '/')).toBe('/')
    expect(resolveStudioSwitchTarget('legacy', '/next/filesystem', '/')).toBe(
      '/filesystem',
    )
    // Next-only route falls back cleanly to legacy root
    expect(resolveStudioSwitchTarget('legacy', '/next/usage', '/')).toBe('/')
    expect(
      resolveStudioSwitchTarget('legacy', '/next/admin/dashboard', '/'),
    ).toBe('/')
    // OAuth callback route falls back to root instead of replaying callback
    expect(resolveStudioSwitchTarget('next', '/oauth/consent', '/')).toBe(
      '/next/',
    )
  })

  it('resolves bidirectional switch targets under subpath base "/studio/"', () => {
    expect(resolveStudioSwitchTarget('next', '/studio/', '/studio/')).toBe(
      '/studio/next/',
    )
    expect(resolveStudioSwitchTarget('next', '/studio', '/studio/')).toBe(
      '/studio/next/',
    )
    expect(
      resolveStudioSwitchTarget('next', '/studio/filesystem', '/studio/'),
    ).toBe('/studio/next/filesystem')
    expect(
      resolveStudioSwitchTarget('legacy', '/studio/next/', '/studio/'),
    ).toBe('/studio/')
    expect(
      resolveStudioSwitchTarget(
        'legacy',
        '/studio/next/admin/users',
        '/studio/',
      ),
    ).toBe('/studio/admin/users')
    expect(
      resolveStudioSwitchTarget('legacy', '/studio/next/usage', '/studio/'),
    ).toBe('/studio/')
  })

  it('invokes navigation callback with the resolved target URL', () => {
    const navigate = vi.fn()
    const target = switchStudioUiVersion(
      'next',
      '/studio/settings',
      navigate,
      '/studio/',
    )
    expect(target).toBe('/studio/next/settings')
    expect(navigate).toHaveBeenCalledWith('/studio/next/settings')
  })
})
