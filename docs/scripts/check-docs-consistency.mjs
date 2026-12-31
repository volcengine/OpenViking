import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Deliberately checks files, structure, frontmatter, redirects, JSON blocks, and local links.
// Run from any directory: node docs/scripts/check-docs-consistency.mjs
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ALLOWED_TOP_DIRS = new Set(['getting-started', 'concepts', 'features', 'agents', 'superagent', 'operate', 'reference'])
const ALLOWED_ROOT_FILES = new Set(['index.md', 'about-us.md'])
const KEBAB_MD = /^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/
const MAX_GETTING_STARTED = 5
const MAX_LINES_BY_SECTION = {
  'getting-started': 220,
  concepts: 220,
  superagent: 220,
  features: 250,
  agents: 250,
  operate: 250,
}

function pages(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const filename = path.join(directory, entry.name)
    return entry.isDirectory() ? pages(filename) : filename.endsWith('.md') ? [filename] : []
  })
}

const localized = ['en', 'zh'].map((locale) => pages(path.join(root, locale)))
const errors = []
const warnings = []
const skipped = []
let jsonCount = 0
let linkCount = 0

for (const [index, files] of localized.entries()) {
  const locale = ['en', 'zh'][index]
  const other = ['zh', 'en'][index]
  let gettingStartedCount = 0

  for (const file of files) {
    const relative = path.relative(path.join(root, locale), file).replaceAll(path.sep, '/')
    const label = path.relative(root, file).replaceAll(path.sep, '/')
    if (!fs.existsSync(path.join(root, other, relative))) errors.push(`${locale}/${relative}: missing ${other} page`)

    const parts = relative.split('/')
    const basename = parts.at(-1)
    if (/^\d+-/.test(basename)) {
      errors.push(`${label}: numeric filename prefix is not allowed; use kebab-case`)
    } else if (!KEBAB_MD.test(basename)) {
      errors.push(`${label}: filename must be lowercase kebab-case`)
    }
    if (parts.length === 1) {
      if (!ALLOWED_ROOT_FILES.has(basename)) {
        errors.push(`${label}: unexpected root-level document (allowed: ${[...ALLOWED_ROOT_FILES].join(', ')})`)
      }
    } else {
      if (!ALLOWED_TOP_DIRS.has(parts[0])) {
        errors.push(`${label}: top-level directory '${parts[0]}' is not in whitelist (${[...ALLOWED_TOP_DIRS].join(', ')})`)
      }
      if (parts.length > 3) {
        errors.push(`${label}: directory nesting exceeds max depth of 2`)
      }
      if (parts[0] === 'getting-started') gettingStartedCount++
    }

    const source = fs.readFileSync(file, 'utf8')
    const lineAt = (offset) => source.slice(0, offset).split('\n').length

    if (relative !== 'index.md') {
      const fm = source.match(/^---\r?\n([\s\S]*?)\r?\n---/)
      if (!fm || !/^description:\s*\S+/m.test(fm[1])) {
        errors.push(`${label}: missing frontmatter 'description' field`)
      }
      if (parts[0] !== 'reference' && relative !== 'about-us.md') {
        const lineCount = source.trimEnd().split('\n').length
        const maxLines = MAX_LINES_BY_SECTION[parts[0]] ?? 250
        if (lineCount > maxLines) {
          const msg = `${label}: ${lineCount} lines (> ${maxLines} max for ${parts[0]}/)`
          if (parts[0] === 'agents') warnings.push(msg)
          else errors.push(msg)
        } else if (lineCount < 60) {
          warnings.push(`${label}: ${lineCount} lines (< 60 advisory minimum; consider merging)`)
        }
      }
    }

    // Mask fences before checking links; example payloads are not page links.
    const prose = source.replace(/^([ \t]*)(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)^\1\2[ \t]*$/gm,
      (block, indent, fence, info, body, offset) => {
        const language = info.trim().split(/\s/)[0]
        if (language === 'json' || language === 'jsonc') {
          try {
            JSON.parse(body)
            jsonCount++
          } catch (error) {
            const unquoted = body.replace(/"(?:\\.|[^"\\])*"/g, '""')
            const reason = language === 'jsonc' ? 'explicit JSONC'
              : /\/\/|\/\*/.test(unquoted) ? 'comments in a json fence'
                : /\.\.\.|…|<[^>]+>/.test(unquoted) ? 'illustrative placeholders' : null
            if (reason) skipped.push({ location: `${label}:${lineAt(offset)}`, reason })
            else errors.push(`${label}:${lineAt(offset)}: invalid JSON: ${error.message}`)
          }
        }
        return block.replace(/[^\n]/g, ' ')
      })
    const links = [...prose.matchAll(/!?\[[^\]\n]*\]\(\s*(<[^>]+>|[^\s)]+)(?:\s+["'][^\n]*?["'])?\s*\)/g)]
    const definitions = [...prose.matchAll(/^ {0,3}\[[^\]\n]+\]:\s*(<[^>]+>|\S+)/gm)]
    for (const match of [...links, ...definitions]) {
      const href = match[1].replace(/^<|>$/g, '')
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(href)) continue
      const pathname = href.split(/[?#]/)[0]
      if (!pathname || /[{}]/.test(pathname)) continue
      let decoded
      try { decoded = decodeURIComponent(pathname) } catch { errors.push(`${label}:${lineAt(match.index)}: invalid URL ${href}`); continue }
      const target = decoded.startsWith('/') ? path.join(root, decoded) : path.resolve(path.dirname(file), decoded)
      const candidates = [target, `${target}.md`, path.join(target, 'index.md')]
      if (target.endsWith('.html')) candidates.push(target.slice(0, -5) + '.md')
      // VitePress serves public assets from the site root.
      if (decoded.startsWith('/')) candidates.push(path.join(root, 'images', decoded))
      linkCount++
      if (!candidates.some((candidate) => fs.existsSync(candidate))) errors.push(`${label}:${lineAt(match.index)}: missing link target ${href}`)
    }
  }

  if (gettingStartedCount > MAX_GETTING_STARTED) {
    errors.push(`docs/${locale}/getting-started has ${gettingStartedCount} pages (max allowed: ${MAX_GETTING_STARTED})`)
  }
}

const redirectsPath = path.join(root, 'redirects.json')
if (fs.existsSync(redirectsPath)) {
  const redirects = JSON.parse(fs.readFileSync(redirectsPath, 'utf8'))
  const sources = new Set(Object.keys(redirects))
  for (const [fromPath, toSpec] of Object.entries(redirects)) {
    const targetPath = toSpec.split('#')[0]
    if (sources.has(targetPath)) {
      errors.push(`redirects.json: chained redirect ${fromPath} -> ${toSpec}`)
    }
    for (const locale of ['en', 'zh']) {
      if (fs.existsSync(path.join(root, locale, `${fromPath}.md`))) {
        errors.push(`redirects.json: source '${fromPath}' collides with live page docs/${locale}/${fromPath}.md`)
      }
      if (!fs.existsSync(path.join(root, locale, `${targetPath}.md`))) {
        errors.push(`redirects.json: target '${targetPath}' missing at docs/${locale}/${targetPath}.md`)
      }
    }
  }
}

console.log(`Checked ${localized[0].length} English and ${localized[1].length} Chinese pages, ${jsonCount} strict JSON blocks, ${linkCount} local links.`)
console.log(`Skipped strict JSON parsing for ${skipped.length} JSONC / illustrative blocks (use --verbose to list).`)
for (const reason of [...new Set(skipped.map((item) => item.reason))]) {
  console.log(`  ${reason}: ${skipped.filter((item) => item.reason === reason).length} (not validated as JSON)`)
}
if (warnings.length) {
  console.log(`Advisory length notes (${warnings.length}):`)
  for (const warning of warnings) console.log(`  - ${warning}`)
}
if (process.argv.includes('--verbose')) console.log(skipped.map((item) => `${item.location}: ${item.reason}`).join('\n'))
if (errors.length) {
  console.error(errors.join('\n'))
  process.exitCode = 1
} else console.log('Documentation consistency checks passed.')
