import { docsLanguageEntry } from './language-entry.js'
import { createLanguagePreference } from './language-preference.js'
import { createThemePreference } from './theme-preference.js'
import { h, defineAsyncComponent, nextTick } from 'vue'
import DefaultTheme, { VPButton } from 'vitepress/theme-without-fonts'
import DocBreadcrumb from './components/DocBreadcrumb.vue'
import AgentPrompt from './components/AgentPrompt.vue'
import DesktopDownloads from './components/DesktopDownloads.vue'
import ArchitectureDiagram from './components/ArchitectureDiagram.vue'
import CompileOverviewDiagram from './components/CompileOverviewDiagram.vue'
import ContextLayersDiagram from './components/ContextLayersDiagram.vue'
import IngestionPipelineDiagram from './components/IngestionPipelineDiagram.vue'
import MemoryExtractionDiagram from './components/MemoryExtractionDiagram.vue'
import PathLockDiagram from './components/PathLockDiagram.vue'
import RetrievalOverviewDiagram from './components/RetrievalOverviewDiagram.vue'
import StorageLayersDiagram from './components/StorageLayersDiagram.vue'
import TenantHierarchyDiagram from './components/TenantHierarchyDiagram.vue'
import VikingBotOverviewDiagram from './components/VikingBotOverviewDiagram.vue'
import SidebarFooter from './components/SidebarFooter.vue'
import SidebarSectionSwitcher from './components/SidebarSectionSwitcher.vue'
import NavScreenFooter from './components/NavScreenFooter.vue'
import ThemeToggle from './components/ThemeToggle.vue'
import LocaleSwitch from './components/LocaleSwitch.vue'
import { withBase } from 'vitepress'
import type { EnhanceAppContext } from 'vitepress'
import CopyMarkdownButton from './CopyMarkdownButton.vue'
import OpenVikingSearch from './OpenVikingSearch.vue'
import ApiExampleTabsEnhancer from './ApiExampleTabsEnhancer.vue'
import DocImageLightbox from './DocImageLightbox.vue'
import { initVikingBotWidget, syncVikingBotLocale } from './vikingbot-widget'
import { trackEvent, trackPageView } from './track'
import { startDocsAttribution } from './attribution'
import './custom.css'
import './reading.css'
import './header.css'

const themePreference = createThemePreference()
const VITEPRESS_THEME_KEY = 'vitepress-theme-appearance'
const LOCAL_PLAYGROUND_URL = 'http://localhost:8080/'
const MAIN_SITE_HOSTS = new Set([
  'www.openviking.ai',
  'openviking.ai',
  'www.openviking.net',
  'openviking.net',
  'localhost:8080',
  '127.0.0.1:8080'
])

// Adopt a choice made on a peer site. VitePress keeps its theme in a ref that
// follows this record through storage events, which the browser only sends to other tabs.
function syncThemeFromPeerSite() {
  try {
    const newValue = themePreference.read()
    const oldValue = localStorage.getItem(VITEPRESS_THEME_KEY)
    if (newValue === oldValue) return
    localStorage.setItem(VITEPRESS_THEME_KEY, newValue)
    window.dispatchEvent(new StorageEvent('storage', {
      key: VITEPRESS_THEME_KEY, oldValue, newValue, storageArea: localStorage
    }))
  } catch { /* Without storage there is no peer choice to adopt. */ }
}

function mainSiteUrl(href: string, useLocalPreview = true) {
  const url = new URL(href, window.location.href)
  const isLocalDocs = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
  const isMainSite = MAIN_SITE_HOSTS.has(url.host)

  if (!isMainSite) return undefined

  if (
    useLocalPreview && isLocalDocs &&
    ['www.openviking.ai', 'openviking.ai', 'www.openviking.net', 'openviking.net'].includes(
      url.hostname
    )
  ) {
    const localUrl = new URL(LOCAL_PLAYGROUND_URL)
    localUrl.pathname = url.pathname
    localUrl.search = url.search
    localUrl.hash = url.hash
    return localUrl
  }

  return url
}

function rewriteMainSiteLinks() {
  document.addEventListener(
    'click',
    (event) => {
      const link = event.target instanceof Element ? event.target.closest('a') : null
      if (!link) return

      const url = mainSiteUrl(link.href, !link.closest('.ov-site-switcher'))
      if (!url) return

      link.href = url.toString()
    },
    true
  )
}

if (typeof window !== 'undefined') {
  rewriteMainSiteLinks()
  window.addEventListener('focus', syncThemeFromPeerSite)
  window.addEventListener('pageshow', syncThemeFromPeerSite)
}

export default {
  extends: DefaultTheme,
  Layout() {
    return h(DefaultTheme.Layout, null, {
      'doc-before': () => [h(DocBreadcrumb), h('div', { class: 'doc-page-actions' }, [
        h(CopyMarkdownButton)
      ])],
      'sidebar-nav-before': () => h(SidebarSectionSwitcher),
      'sidebar-nav-after': () => h(SidebarFooter),
      'doc-after': () => [h(ApiExampleTabsEnhancer), h(DocImageLightbox)],
      'nav-bar-content-after': () => [h(OpenVikingSearch), h(LocaleSwitch), h(ThemeToggle)],
      'nav-screen-content-after': () => h(NavScreenFooter)
    })
  },
  enhanceApp({ app, router }: EnhanceAppContext) {
    app.component('VPButton', VPButton)
    app.component('AgentPrompt', AgentPrompt)
    app.component('DesktopDownloads', DesktopDownloads)
    app.component('ArchitectureDiagram', ArchitectureDiagram)
    app.component('CompileOverviewDiagram', CompileOverviewDiagram)
    app.component('ContextLayersDiagram', ContextLayersDiagram)
    app.component('IngestionPipelineDiagram', IngestionPipelineDiagram)
    app.component('MemoryExtractionDiagram', MemoryExtractionDiagram)
    app.component('PathLockDiagram', PathLockDiagram)
    app.component('RetrievalOverviewDiagram', RetrievalOverviewDiagram)
    app.component('StorageLayersDiagram', StorageLayersDiagram)
    app.component('TenantHierarchyDiagram', TenantHierarchyDiagram)
    app.component('VikingBotOverviewDiagram', VikingBotOverviewDiagram)
    app.component('DocsHome', defineAsyncComponent(() => import('./components/DocsHome.vue')))
    if (import.meta.env.SSR || typeof window === 'undefined') return

    const attribution = startDocsAttribution(withBase('/'))
    import.meta.hot?.dispose(attribution.dispose)
    const policy = createLanguagePreference()
    const previousBeforeHook = router.onBeforeRouteChange
    router.onBeforeRouteChange = async (to: string) => {
      if (await previousBeforeHook?.(to) === false) return false
      const languageTarget = docsLanguageEntry(new URL(to, location.href).href, withBase('/'), policy)
      const target = attribution.routeTarget(languageTarget ?? to) ?? languageTarget
      if (target) {
        void router.go(target)
        return false
      }
    }
    trackPageView(window.location.pathname)
    document.addEventListener('click', (event) => {
      const block = (event.target as Element).closest?.('.vp-doc div[class*="language-"] > button.copy')?.parentElement
      if (!block) return
      const language = [...block.classList].find(name => name.startsWith('language-'))?.slice('language-'.length) ?? ''
      trackEvent('copy-code', { language })
    })
    initVikingBotWidget((path) => void router.go(path))

    const previousHook = router.onAfterRouteChanged
    router.onAfterRouteChanged = (to: string) => {
      previousHook?.(to)
      trackPageView(to.split('?')[0].split('#')[0])
      // Update the existing widget after VitePress applies the page language.
      syncVikingBotLocale()
      void nextTick().then(attribution.refresh)
    }
  }
}
