import { describe, expect, it } from 'vitest'

import type { RemoteSourceOptionState } from '#/features/workbench/resources/lib/resource-source-strategy'
import {
  buildRemoteSourceRequestOptions,
  getRemoteResourceCapabilities,
} from '#/features/workbench/resources/lib/resource-source-strategy'

const DEFAULT_STATE: RemoteSourceOptionState = {
  feishu: {
    accessToken: '',
    authMode: 'app',
    maxDownloadGb: '',
    refreshToken: '',
  },
  git: {
    authMode: 'public',
    refMode: 'branch',
    refValue: '',
    supportsHttpAuth: false,
    token: '',
    username: 'oauth2',
  },
  watchEnabled: false,
  web: {
    allowExternalLinks: false,
    depth: '1',
    excludePaths: '',
    includePaths: '',
    maxPages: '50',
    mode: 'auto',
    skipDownloadLinks: true,
  },
}

describe('remote resource source strategy', () => {
  it('declares TOS as an exact, connector-only, non-watchable source', () => {
    expect(getRemoteResourceCapabilities('tos')).toEqual({
      exactDestination: true,
      nativeOptions: false,
      watch: false,
    })
    expect(buildRemoteSourceRequestOptions('tos', DEFAULT_STATE)).toEqual({
      add_type: 'tos',
    })
  })

  it('builds watched Feishu user credentials', () => {
    const state: RemoteSourceOptionState = {
      ...DEFAULT_STATE,
      feishu: {
        accessToken: 'u-token',
        authMode: 'user',
        maxDownloadGb: '',
        refreshToken: 'r-token',
      },
      watchEnabled: true,
    }

    expect(buildRemoteSourceRequestOptions('feishu', state)).toEqual({
      args: {
        feishu_access_token: 'u-token',
        feishu_refresh_token: 'r-token',
      },
    })
  })

  it('converts the Feishu download limit from GB to bytes', () => {
    const state: RemoteSourceOptionState = {
      ...DEFAULT_STATE,
      feishu: {
        ...DEFAULT_STATE.feishu,
        maxDownloadGb: '3',
      },
    }

    expect(buildRemoteSourceRequestOptions('feishu', state)).toEqual({
      args: {
        feishu_max_download_bytes: 3 * 1024 * 1024 * 1024,
      },
    })
  })

  it('omits the Feishu download limit when it is empty or invalid', () => {
    for (const maxDownloadGb of ['', '0', '-1', 'abc']) {
      const state: RemoteSourceOptionState = {
        ...DEFAULT_STATE,
        feishu: { ...DEFAULT_STATE.feishu, maxDownloadGb },
      }

      expect(buildRemoteSourceRequestOptions('feishu', state)).toEqual({})
    }
  })

  it('forwards recursive web limits for server validation', () => {
    const state: RemoteSourceOptionState = {
      ...DEFAULT_STATE,
      web: {
        ...DEFAULT_STATE.web,
        depth: '-1',
        mode: 'recursive',
      },
    }

    expect(buildRemoteSourceRequestOptions('webPage', state)).toEqual({
      args: {
        allow_external_links: false,
        depth: -1,
        exclude_paths: undefined,
        include_paths: undefined,
        max_pages: 50,
        site: false,
        skip_download_links: true,
      },
    })
  })

  it('builds site filters as top-level comma-delimited patterns', () => {
    const state: RemoteSourceOptionState = {
      ...DEFAULT_STATE,
      web: {
        ...DEFAULT_STATE.web,
        excludePaths: '/archive\n/private',
        includePaths: '/docs, /zh/',
        mode: 'site',
      },
    }

    expect(buildRemoteSourceRequestOptions('webPage', state)).toEqual({
      args: {
        max_pages: 50,
        site: true,
      },
      exclude: '/archive,/private',
      include: '/docs,/zh/',
    })
  })

  it('does not build token authentication for a non-HTTPS Git source', () => {
    const state: RemoteSourceOptionState = {
      ...DEFAULT_STATE,
      git: {
        ...DEFAULT_STATE.git,
        authMode: 'token',
        token: 'secret-token',
      },
    }

    expect(buildRemoteSourceRequestOptions('git', state)).toEqual({ args: {} })
  })
})
