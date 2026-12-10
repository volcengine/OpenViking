// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { WorkbenchFileBrowser } from './workbench-file-browser'

const state = vi.hoisted(() => ({
  connection: {
    baseUrl: 'http://service.test',
    serviceSelection: 'opensource' as 'opensource' | 'volcengine',
    accountId: 'team',
    userId: 'alice',
    apiKey: 'user-secret',
    adminApiKey: 'root-secret',
  },
  serverMode: 'api_key',
  fileBrowserProps: null as Record<string, unknown> | null,
}))

vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({
    connection: state.connection,
    serverMode: state.serverMode,
  }),
}))

vi.mock('@openviking/react/client', () => ({
  OV_PATHS: { contentWrite: '/api/v1/content/write' },
  OpenVikingProvider: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}))

vi.mock('@openviking/react/modules/file-browser', () => ({
  FileBrowser: (props: Record<string, unknown>) => {
    state.fileBrowserProps = props
    return <div data-testid="file-browser" />
  },
}))

vi.mock('@openviking/react/modules/file-browser/style.css', () => ({}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

beforeEach(() => {
  state.connection = {
    baseUrl: 'http://service.test',
    serviceSelection: 'opensource',
    accountId: 'team',
    userId: 'alice',
    apiKey: 'user-secret',
    adminApiKey: 'root-secret',
  }
  state.serverMode = 'api_key'
  state.fileBrowserProps = null
})

afterEach(cleanup)

it('enables agentConnect for open-source api_key and hosted connections', () => {
  render(<WorkbenchFileBrowser onDocumentSaved={vi.fn()} />)
  expect(state.fileBrowserProps?.agentConnect).toEqual({
    apiKey: 'user-secret',
    baseUrl: 'http://service.test',
    showOverseasTag: false,
  })

  cleanup()
  state.connection.serviceSelection = 'volcengine'
  state.connection.baseUrl = 'https://api.vikingdb.cn-beijing.volces.com/ov'
  state.serverMode = 'checking'
  render(<WorkbenchFileBrowser onDocumentSaved={vi.fn()} />)
  expect(state.fileBrowserProps?.agentConnect).toEqual({
    apiKey: 'user-secret',
    baseUrl: 'https://api.vikingdb.cn-beijing.volces.com/ov',
    showOverseasTag: false,
  })
})

it.each(['dev', 'trusted', 'oidc', 'ldap'] as const)(
  'omits agentConnect in open-source %s mode',
  (mode) => {
    state.serverMode = mode
    render(<WorkbenchFileBrowser onDocumentSaved={vi.fn()} />)
    expect(state.fileBrowserProps?.agentConnect).toBeUndefined()
  },
)
