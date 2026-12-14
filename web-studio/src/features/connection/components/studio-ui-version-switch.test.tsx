// @vitest-environment jsdom
import '#/i18n'
import { StudioUiVersionSwitch } from '#/features/connection/components/studio-ui-version-switch'
import { flushCredentialStorage } from '#/features/connection/lib/credential-storage'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('#/features/connection/lib/credential-storage', () => ({
  flushCredentialStorage: vi.fn().mockResolvedValue(undefined),
}))

describe('StudioUiVersionSwitch', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.clearAllMocks()
    window.history.replaceState(null, '', '/')
  })

  it('flushes credentials and switches to legacy root under default base "/"', async () => {
    vi.stubEnv('BASE_URL', '/')
    window.history.replaceState(null, '', '/next/filesystem')
    const navigate = vi.fn()
    const onBeforeSwitch = vi.fn()

    render(
      <StudioUiVersionSwitch
        onBeforeSwitch={onBeforeSwitch}
        navigate={navigate}
      />,
    )

    fireEvent.click(screen.getByTestId('studio-ui-version-switch-legacy'))

    await waitFor(() => {
      expect(navigate).toHaveBeenCalledWith('/filesystem')
    })
    expect(onBeforeSwitch).toHaveBeenCalledTimes(1)
    expect(flushCredentialStorage).toHaveBeenCalledTimes(1)
  })

  it('switches to legacy subpath under "--base=/studio/" in menu variant', async () => {
    vi.stubEnv('BASE_URL', '/studio/')
    window.history.replaceState(null, '', '/studio/next/admin/users')
    const navigate = vi.fn()

    render(<StudioUiVersionSwitch variant="menu" navigate={navigate} />)

    fireEvent.click(screen.getByTestId('studio-ui-version-switch-legacy-menu'))

    await waitFor(() => {
      expect(navigate).toHaveBeenCalledWith('/studio/admin/users')
    })
  })

  it('renders setup variant and navigates even if credential flush rejects', async () => {
    vi.stubEnv('BASE_URL', '/studio/')
    vi.mocked(flushCredentialStorage).mockRejectedValueOnce(new Error('disk'))
    window.history.replaceState(null, '', '/studio/next/onboarding')
    const navigate = vi.fn()

    render(<StudioUiVersionSwitch variant="setup" navigate={navigate} />)

    fireEvent.click(screen.getByTestId('studio-ui-version-switch-legacy-setup'))

    await waitFor(() => {
      expect(navigate).toHaveBeenCalledWith('/studio/onboarding')
    })
  })
})
