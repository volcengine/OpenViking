import '@arco-design/web-react/es/_util/react-19-adapter'
import { registerCredentialStorageNotifications } from '#/features/connection/components/credential-storage-notice'
import { queryClient } from '#/app/providers/query-client'
import {
  initializeCredentialStorage,
  credentialStorageMode,
} from '#/features/connection/lib/credential-storage'
import '#/i18n'
import i18n from '#/i18n/core'
import { routeTree } from '#/routeTree.gen'
import { initializeSessionSecretStorage } from '#/shared/lib/session-secret-storage'
import { getNextRouterBasePath } from '#/shared/lib/studio-ui-version'
import { TooltipProvider } from '#/shared/ui/tooltip'
import { getI18n as getSharedUiI18n } from '@openviking/react/i18n'
import { QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider, createRouter } from '@tanstack/react-router'
import { ThemeProvider } from 'next-themes'
import ReactDOM from 'react-dom/client'

const router = createRouter({
  routeTree,
  basepath: getNextRouterBasePath(),
  defaultPreload: 'intent',
  scrollRestoration: true,
})

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}

const rootElement = document.getElementById('app')!

function syncSharedUiLanguage(language: string) {
  return getSharedUiI18n().changeLanguage(
    language.startsWith('zh') ? 'zh' : 'en',
  )
}

i18n.on('languageChanged', syncSharedUiLanguage)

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
  await syncSharedUiLanguage(i18n.resolvedLanguage ?? i18n.language)
  registerCredentialStorageNotifications((key) => i18n.t(`studio:${key}`))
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
