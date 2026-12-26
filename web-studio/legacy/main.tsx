import { queryClient } from '#legacy/app/providers/query-client'
import {
  initializeCredentialStorage,
  credentialStorageMode,
} from '#legacy/features/connection/lib/credential-storage'
import '#legacy/i18n'
import i18n from '#legacy/i18n/core'
import { routeTree } from '#legacy/routeTree.gen'
import { TooltipProvider } from '#legacy/shared/ui/tooltip'
import { QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider, createRouter } from '@tanstack/react-router'
import { ThemeProvider } from 'next-themes'
import ReactDOM from 'react-dom/client'
import { toast } from 'sonner'
import { initializeSessionSecretStorage } from '../src/shared/lib/session-secret-storage'
import { getLegacyRouterBasePath } from '../src/shared/lib/studio-ui-version'

const router = createRouter({
  routeTree,
  basepath: getLegacyRouterBasePath(),
  defaultPreload: 'intent',
  scrollRestoration: true,
})

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}

const rootElement = document.getElementById('app')!

async function start() {
  try {
    await initializeCredentialStorage()
    if (credentialStorageMode() === 'session') {
      window.sessionStorage.removeItem('ov_studio_workspace_selected')
    }
  } catch {
    rootElement.textContent = i18n.t('studio:credentialStorage.startError')
    return
  }
  await initializeSessionSecretStorage()
  window.addEventListener('ov-credential-storage-error', () => {
    toast.error(i18n.t('studio:credentialStorage.saveError'), {
      id: 'credential-storage',
      duration: Infinity,
    })
  })
  if (!rootElement.innerHTML) {
    const root = ReactDOM.createRoot(rootElement)
    root.render(
      <ThemeProvider attribute="class" defaultTheme="system" enableSystem>
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <RouterProvider router={router} />
          </TooltipProvider>
        </QueryClientProvider>
      </ThemeProvider>,
    )
  }
}
void start()
