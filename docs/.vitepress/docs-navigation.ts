import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DefaultTheme } from 'vitepress'
import { sections, type Locale, type DocSection } from './theme/docs-sections.ts'

const docsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export function titleFromMarkdown(filePath: string): string {
  const content = fs.readFileSync(filePath, 'utf8')
  const heading = content.match(/^#\s+(.+)$/m)?.[1]
  return (heading || path.basename(filePath, '.md')).trim()
}

export function docPageTitle(locale: Locale, pagePath: string): string {
  return titleFromMarkdown(path.join(docsRoot, locale, `${pagePath}.md`))
}

export function sectionSidebar(locale: Locale, section: DocSection): DefaultTheme.SidebarItem[] {
  const hint = locale === 'zh' ? '跳转到其他章节' : 'Go to another section'
  const crossIcon = `<span class="ov-sidebar-cross-link" role="img" aria-label="${hint}" title="${hint}"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3h7v7m0-7L10 14M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5"/></svg></span>`
  return section.groups.map(group => ({
    text: group[locale],
    ...(group.collapsed !== undefined ? { collapsed: group.collapsed } : {}),
    items: group.pages.map(page => ({
      text: (page[locale] ?? docPageTitle(locale, page.path)) + (page.reference ? crossIcon : ''),
      link: `/${locale}/${page.path}`
    }))
  }))
}

export function documentationSections(locale: Locale) {
  return sections.map(section => ({ ...section, text: section[locale], items: sectionSidebar(locale, section) }))
}

export function documentationNav(locale: Locale): DefaultTheme.NavItem[] {
  return [
    ...sections.map(section => ({
      text: section[locale],
      link: `/${locale}/${section.entry}`,
      activeMatch: `^/${locale}/${section.id}(?:/|$)`
    })),
    {
      text: locale === 'zh' ? '关于我们' : 'About',
      link: `/${locale}/about-us`,
      activeMatch: `^/${locale}/about-us(?:\\.html)?/?$`
    }
  ]
}

export function documentationSidebars(locale: Locale): DefaultTheme.SidebarMulti {
  const sidebar: DefaultTheme.SidebarMulti = {}
  for (const section of sections) {
    sidebar[`/${locale}/${section.id}/`] = sectionSidebar(locale, section)
  }
  return sidebar
}
