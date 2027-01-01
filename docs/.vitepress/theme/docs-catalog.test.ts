import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import catalog from './docs-catalog.data.ts'
import { documentationNav, documentationSidebars } from '../docs-navigation.ts'
import { sectionForPage, sections, standalonePages, type Locale } from './docs-sections.ts'

const data = catalog.load()
const standaloneSet = new Set<string>(standalonePages)

for (const locale of ['en', 'zh'] as Locale[]) {
  test(`${locale}: every published article has one owner matching its top-level directory`, () => {
    const root = fileURLToPath(new URL(`../../${locale}/`, import.meta.url))
    const files = readdirSync(root, { recursive: true }) as string[]
    const expected = files.filter(file => file.endsWith('.md') && file !== 'index.md')
      .map(file => file.slice(0, -3).replaceAll('\\', '/'))
      .filter(file => !standaloneSet.has(file))
      .sort()
    const pages = data[locale].flatMap(section => section.pages)
    assert.equal(new Set(pages.map(page => page.href)).size, pages.length)
    assert.deepEqual(pages.map(page => page.href.slice(locale.length + 2)).sort(), expected)

    const sidebars = documentationSidebars(locale)
    const nav = documentationNav(locale)
    assert.equal(nav.length, 8)
    const aboutNav = nav.at(-1)!
    assert.equal(aboutNav.link, `/${locale}/about-us`)
    for (const page of pages) {
      const rel = page.href.slice(locale.length + 2)
      assert.ok(existsSync(fileURLToPath(new URL(`../../${page.href.slice(1)}.md`, import.meta.url))), page.href)
      const owner = sectionForPage(`${page.href.slice(1)}.md`)!
      assert.ok(owner, page.href)
      assert.equal(rel.split('/')[0], owner.id, `${page.href} must live under ${owner.id}/`)
      assert.ok(sidebars[`/${locale}/${owner.id}/`], page.href)
      for (const suffix of ['', '.html', '/']) {
        const matches = nav.filter(item => 'activeMatch' in item && new RegExp(item.activeMatch!).test(page.href + suffix))
        assert.equal(matches.length, 1, `${page.href}${suffix}`)
        assert.equal(matches[0].text, owner[locale])
      }
    }
    for (const page of standalonePages) {
      assert.ok(existsSync(fileURLToPath(new URL(`../../${locale}/${page}.md`, import.meta.url))), page)
    }
  })

  test(`${locale}: getting-started and concepts stay compact and focused`, () => {
    const start = sections.find(section => section.id === 'getting-started')!
    const startPages = data[locale].find(section => section.id === 'getting-started')!.pages
    assert.equal(start.entry, 'getting-started/quickstart')
    assert.ok(startPages.length <= 5, `getting-started has ${startPages.length} pages (max 5)`)
    for (const page of startPages) {
      assert.ok(page.title.length <= (locale === 'zh' ? 12 : 24), page.title)
    }

    const conceptPages = data[locale].find(section => section.id === 'concepts')!.pages
    assert.ok(conceptPages.length <= 8, `concepts has ${conceptPages.length} pages (max 8)`)
    assert.equal(conceptPages[0].href, `/${locale}/concepts/architecture`)
  })

  test(`${locale}: every article uses its H1 as the sidebar and homepage title`, () => {
    for (const section of data[locale]) {
      for (const page of section.pages) {
        const source = readFileSync(new URL(`../../${page.href.slice(1)}.md`, import.meta.url), 'utf8')
        const heading = source.match(/^#\s+(.+)$/m)?.[1].trim()
        assert.ok(heading, `Missing H1: ${page.href}`)
        assert.equal(page.title, heading, page.href)
      }
    }
  })

  test(`${locale}: navigation uses flat task groups and cleanly splits reference domains`, () => {
    const sidebars = documentationSidebars(locale)
    for (const section of sections) {
      const sidebar = sidebars[`/${locale}/${section.id}/`]
      assert.ok(Array.isArray(sidebar))
      for (const group of sidebar) {
        assert.ok(group.items?.length)
        assert.ok(group.items.every(item => item.link && !item.items), group.text)
      }
    }
    assert.equal(sectionForPage(`${locale}/agents/claude-code.md`)?.id, 'agents')
    assert.equal(sectionForPage(`${locale}/agents/gateway/overview.md`)?.id, 'agents')
    assert.equal(sectionForPage(`${locale}/superagent/overview.md`)?.id, 'superagent')
    assert.equal(sectionForPage(`${locale}/features/resources.md`)?.id, 'features')
    assert.equal(sectionForPage(`${locale}/operate/deployment/upgrade.md`)?.id, 'operate')
    assert.equal(sectionForPage(`${locale}/reference/api/overview.md`)?.id, 'reference')
    assert.equal(sectionForPage(`${locale}/reference/cli/ov.md`)?.id, 'reference')
    assert.equal(sectionForPage(`${locale}/reference/config/server.md`)?.id, 'reference')
  })
}

test('English and Chinese discovery maps expose the same pages in the same order', () => {
  assert.deepEqual(data.en.map(s => s.pages.map(p => p.href.replace('/en/', '/'))),
    data.zh.map(s => s.pages.map(p => p.href.replace('/zh/', '/'))))
})
