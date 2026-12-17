import { registerServiceWorker } from '#/app/lib/service-worker'
import {
  getDeployBasePath,
  isNextUiPathname,
} from '#/shared/lib/studio-ui-version'

// PWA: register the service worker at the deployment base path so the scope
// matches the manifest's start_url / scope. Register here before dynamic entry
// imports so we never miss the window "load" event when document.readyState is
// already "complete". Production builds only — the vite dev server's HMR
// doesn't play nicely with a SW intercepting requests.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  const basePath = getDeployBasePath() || '/'
  const register = () => {
    void registerServiceWorker(navigator.serviceWorker, basePath)
  }
  if (document.readyState === 'complete') {
    register()
  } else {
    window.addEventListener('load', register, { once: true })
  }
}

function renderEntryLoadFailure(): void {
  const rootElement = document.getElementById('app')
  if (!rootElement || rootElement.innerHTML) return

  const isZh =
    (typeof navigator !== 'undefined' &&
      navigator.language.toLowerCase().startsWith('zh')) ||
    document.documentElement.lang.toLowerCase().startsWith('zh')

  const container = document.createElement('div')
  container.setAttribute('role', 'alert')
  container.style.cssText =
    'display:flex;min-height:100svh;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px;font-family:system-ui,-apple-system,sans-serif;text-align:center;'

  const message = document.createElement('p')
  message.style.cssText = 'margin:0;font-size:14px;color:#52525b;'
  message.textContent = isZh
    ? '页面资源加载失败（可能版本已更新），请刷新页面重试。'
    : 'Failed to load application assets (a new version may have been deployed). Please reload the page.'

  const button = document.createElement('button')
  button.type = 'button'
  button.style.cssText =
    'padding:6px 14px;border-radius:6px;border:1px solid #d4d4d8;background:#fff;color:#18181b;font-size:13px;cursor:pointer;'
  button.textContent = isZh ? '刷新页面' : 'Reload'
  button.addEventListener('click', () => {
    window.location.reload()
  })

  container.append(message, button)
  rootElement.replaceChildren(container)
}

const pathname = typeof window !== 'undefined' ? window.location.pathname : '/'

const entryPromise = isNextUiPathname(pathname)
  ? import('./next-entry')
  : import('#legacy/main')

void entryPromise.catch((error: unknown) => {
  console.error('Failed to bootstrap OpenViking Studio entry', error)
  renderEntryLoadFailure()
})
