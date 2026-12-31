// @vitest-environment jsdom

import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AppShell } from '#/app/layouts/app-shell'

const stubs = vi.hoisted(() => ({
  setup: () => ({
    StudioSetup: ({
      onComplete,
    }: {
      onComplete: (connection: object) => void
    }) => <button onClick={() => onComplete({})}>finish setup</button>,
  }),
  passthrough: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
vi.mock('#/features/connection/components/studio-setup', stubs.setup)
vi.mock('#/features/connection/lib/onboarding', () => ({
  needsStudioSetup: () => true,
  studioSetupDestination: () => '/home',
}))
vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  AppConnectionProvider: stubs.passthrough,
}))
vi.mock('#/features/connection/components/studio-ui-provider', () => ({
  StudioUiProvider: stubs.passthrough,
}))
vi.mock('#/app/layouts/connection-boundary', () => ({
  IdentityScopedAppShell: stubs.passthrough,
}))

function renderShell(initialEntry: string) {
  const rootRoute = createRootRoute({
    component: () => (
      <AppShell>
        <Outlet />
      </AppShell>
    ),
  })
  const page = (path: string) =>
    createRoute({
      getParentRoute: () => rootRoute,
      path,
      component: () => <output>{path}</output>,
    })
  const router = createRouter({
    routeTree: rootRoute.addChildren(
      ['/onboarding', '/home', '/oauth/consent', '/oauth/verify'].map(page),
    ),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  })
  render(<RouterProvider router={router as never} />)
  return router
}

beforeEach(() => {
  // jsdom does not implement scrolling, which the router triggers on navigation.
  vi.stubGlobal('scrollTo', vi.fn())
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('first-use setup', () => {
  it.each(['/oauth/consent?pending=request-1', '/oauth/verify'])(
    'keeps %s and returns to it after the setup',
    async (entry) => {
      const router = renderShell(entry)

      const finish = await screen.findByText('finish setup')
      expect(router.history.location.href).toBe(entry)

      fireEvent.click(finish)

      expect(await screen.findByText(entry.split('?')[0])).toBeTruthy()
      expect(router.history.location.href).toBe(entry)
    },
  )

  it('still sends other pages to /onboarding and then to the workspace', async () => {
    const router = renderShell('/home?tab=1')

    fireEvent.click(await screen.findByText('finish setup'))

    await waitFor(() => expect(router.history.location.pathname).toBe('/home'))
    expect(router.history.location.search).toBe('')
  })
})
