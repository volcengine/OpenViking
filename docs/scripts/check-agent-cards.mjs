import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ALIASES, HARNESSES } from '../../examples/memory-plugin-shared/installer/catalog.mjs'

// Every host the installer supports must have an entry in images/agents/<lang>/index.json, and every
// detailPath there must point at an existing card in the same language.
// Run from any directory: node docs/scripts/check-agent-cards.mjs
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../images/agents')

// Installer harness -> index.json id, where the two differ.
const INDEX_ID = {
  claude: 'claude-code',
  'trae-cn': 'trae', // the TRAE card covers TRAE CN and TraeCode CLI 2.0
  'trae-cli': 'trae',
  mcode: 'minimax-code',
  kimicode: 'kimi-code',
  dsh: 'deepseek-harness',
  'dsh-desktop': 'deepseek-harness', // one card for the CLI and Desktop
}

const harnesses = [...HARNESSES.map(({ id }) => id), ...Object.keys(ALIASES)]
const errors = []

for (const lang of ['en', 'zh']) {
  const label = `images/agents/${lang}/index.json`
  const index = JSON.parse(fs.readFileSync(path.join(root, lang, 'index.json'), 'utf8'))
  // `cli` (the ov command line) is an access method, the other harnesses are agents.
  const entries = [...index.accessMethods, ...index.agents]
  const ids = new Set(entries.map(({ id }) => id))

  for (const harness of harnesses) {
    const id = INDEX_ID[harness] ?? harness
    if (!ids.has(id)) errors.push(`${label}: no entry '${id}' for installer harness '${harness}'`)
  }

  const base = `${index.cdnBaseUrl}agents/${lang}/`
  for (const { id, detailPath } of entries.flatMap((entry) => [entry, ...(entry.tabs ?? [])])) {
    if (!detailPath?.startsWith(base) || !fs.existsSync(path.join(root, lang, detailPath.slice(base.length)))) {
      errors.push(`${label}: '${id}' has no card at ${detailPath}`)
    }
  }
}

if (errors.length) {
  console.error(errors.join('\n'))
  process.exitCode = 1
} else console.log(`Agent card checks passed for ${harnesses.length} installer harnesses.`)
