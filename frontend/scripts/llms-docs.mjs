import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transformMdxToPlainMarkdown } from './llms-markdown.mjs';

const DEFAULT_ORIGIN = 'https://docs.openviking.ai';
const DEFAULT_BASE = '/ui/';

const SECTIONS = [
  {
    title: 'Guide',
    pages: [
      { slug: 'guide/getting-started', includeFull: true },
      { slug: 'guide/client', includeFull: true },
      { slug: 'guide/i18n', includeFull: true },
      { slug: 'guide/analytics', includeFull: false },
      { slug: 'guide/monitoring', includeFull: true },
      { slug: 'guide/monitoring-events', includeFull: false },
      { slug: 'guide/changelog', includeFull: false, ext: '.md' },
    ],
  },
  {
    title: 'Business Components',
    pages: [
      { slug: 'components/index', includeFull: true },
      { slug: 'components/file-tree', includeFull: true },
      { slug: 'components/file-preview', includeFull: true },
      { slug: 'components/viking-bot', includeFull: true },
      { slug: 'components/command-console', includeFull: true },
      { slug: 'components/agent-connect', includeFull: true },
      { slug: 'components/middle-ellipsis-path', includeFull: true },
      { slug: 'components/error-content', includeFull: true },
      { slug: 'components/icons', includeFull: true },
    ],
  },
  {
    title: 'Data-Connected Blocks',
    pages: [
      { slug: 'modules/index', includeFull: true },
      { slug: 'modules/file-browser', includeFull: true },
      { slug: 'modules/console', includeFull: true },
      { slug: 'modules/scope-cascade', includeFull: true },
    ],
  },
];

const AGENT_QUICK_FACTS = [
  '- Install: `pnpm add react@^19 react-dom@^19 @openviking/react @arco-design/web-react@^2.66.15`',
  "- App entry setup (once): `import '@arco-design/web-react/es/_util/react-19-adapter';`, plus `import '@arco-design/web-react/dist/css/arco.css';` only if the host does not already load a custom Arco theme package.",
  '- Explicit CSS: JS entries never auto-import CSS. Import the matching subpath `style.css` (e.g. `@openviking/react/components/file-tree/style.css`) or `@openviking/react/style.css`.',
  '- Explicit height: `FileTree`, `FilePreview`, `VikingBot`, `CommandConsole`, `FileBrowser`, and `Console` fill 100% of their parent height; wrap them in a container with an explicit height.',
  '- Unified `baseUrl` naming: both `OpenVikingProvider` and `createOvClient` use `baseUrl` (lowercase `rl`, excluding `/api/v1`).',
  '- CORS and cookies: requests default to `credentials: \'include\'`. Set `credentials="omit"` or `"same-origin"` on `OpenVikingProvider` when authenticating with `apiKey` alone across origins.',
  "- Internationalization: default language is `zh`. Call `initI18n('en')` from `@openviking/react/i18n` at startup; switch languages at runtime with `getI18n().changeLanguage(lang)`.",
  '- Dark mode: components follow `.dark` on `<html>` (managed by `OpenVikingThemeProvider` from `@openviking/react/theme` or by the host alongside `arco-theme="dark"` on `<body>`).',
  '- Component slots: pass stable component references for contextual component slots (`slots.rowTrailing`, `slots.fileIcon`, etc.).',
];

export function buildLlmsArtifacts({
  root,
  siteOrigin = process.env.DOCS_SITE_URL || DEFAULT_ORIGIN,
  base = DEFAULT_BASE,
} = {}) {
  const frontendRoot = root ?? fileURLToPath(new URL('../', import.meta.url));
  const docsDir = join(frontendRoot, 'docs/docs');
  const origin = siteOrigin.replace(/\/$/, '');
  const normalizedBase = base.endsWith('/') ? base : `${base}/`;
  const urlPrefix = `${origin}${normalizedBase}`;
  const files = new Map();

  const indexLines = [
    '# OpenViking UI (`@openviking/react`)',
    '',
    '> React 19 business components and data-connected blocks for OpenViking context databases.',
    '',
    '## Quick Integration Facts for Coding Agents',
    '',
    ...AGENT_QUICK_FACTS,
    `- Full documentation bundle (excluding changelog & event catalogue): ${urlPrefix}llms-full.txt`,
    '- Source repository: https://github.com/volcengine/OpenViking/tree/main/frontend',
    '',
  ];

  const fullLines = [
    '# OpenViking UI (`@openviking/react`) — Full Documentation',
    '',
    '> Clean English Markdown documentation for Coding Agents and LLMs. All inline TSX snippets use only public `@openviking/react` APIs.',
    '',
  ];

  for (const section of SECTIONS) {
    indexLines.push(`## ${section.title}`, '');
    for (const page of section.pages) {
      const ext = page.ext ?? '.mdx';
      const enPath = join(docsDir, 'en', `${page.slug}${ext}`);
      const zhPath = join(docsDir, 'zh', `${page.slug}${ext}`);
      const enDoc = transformMdxToPlainMarkdown(
        readFileSync(enPath, 'utf8'),
        enPath,
      );
      const zhDoc = transformMdxToPlainMarkdown(
        readFileSync(zhPath, 'utf8'),
        zhPath,
      );

      const enAsset = `en/${page.slug}.md`;
      const zhAsset = `zh/${page.slug}.md`;
      files.set(enAsset, enDoc.markdown);
      files.set(zhAsset, zhDoc.markdown);

      const descSuffix = enDoc.description ? `: ${enDoc.description}` : '';
      indexLines.push(
        `- [${enDoc.title}](${urlPrefix}${enAsset})${descSuffix}`,
      );

      if (page.includeFull) {
        fullLines.push(
          '---',
          `url: ${urlPrefix}${enAsset}`,
          '---',
          '',
          enDoc.markdown.trim(),
          '',
        );
      }
    }
    indexLines.push('');
  }

  indexLines.push(
    '## Chinese Documentation (简体中文)',
    '',
    `- [快速开始](${urlPrefix}zh/guide/getting-started.md)`,
    `- [请求客户端](${urlPrefix}zh/guide/client.md)`,
    `- [业务组件总览](${urlPrefix}zh/components/index.md)`,
    `- [区块概览](${urlPrefix}zh/modules/index.md)`,
    '',
  );

  fullLines.push(
    '---',
    '',
    '## Additional Reference Pages (Fetch On Demand)',
    '',
    `- [Interaction analytics event catalogue](${urlPrefix}en/guide/analytics.md)`,
    `- [Monitoring event catalogue](${urlPrefix}en/guide/monitoring-events.md)`,
    `- [Release notes](${urlPrefix}en/guide/changelog.md)`,
    '',
  );

  files.set('llms.txt', `${indexLines.join('\n').trim()}\n`);
  files.set('llms-full.txt', `${fullLines.join('\n').trim()}\n`);
  return files;
}

export function validateLlmsArtifacts(files) {
  const llmsTxt = files.get('llms.txt');
  const llmsFull = files.get('llms-full.txt');
  if (!llmsTxt || !llmsFull) {
    throw new Error('Missing llms.txt or llms-full.txt in generated artifacts');
  }
  if (/from\s+['"]#/.test(llmsFull) || /from\s+['"]@rspress\//.test(llmsFull)) {
    throw new Error(
      'Generated llms-full.txt leaked private #alias or @rspress import',
    );
  }
  if (/<Tabs>|<Tab\s/.test(llmsFull)) {
    throw new Error('Generated llms-full.txt contains unexpanded <Tabs> JSX');
  }
}

function main() {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const outIdx = args.indexOf('--out');
  const outDir = outIdx >= 0 ? args[outIdx + 1] : null;
  const root = fileURLToPath(new URL('../', import.meta.url));
  const files = buildLlmsArtifacts({ root });
  validateLlmsArtifacts(files);

  if (outDir) {
    const absOut = resolve(root, outDir);
    for (const [relPath, content] of files) {
      const target = join(absOut, relPath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, 'utf8');
    }
    console.log(
      `Generated ${files.size} LLM documentation artifacts in ${outDir} (llms.txt: ${files.get('llms.txt').length} bytes, llms-full.txt: ${files.get('llms-full.txt').length} bytes).`,
    );
  } else if (check) {
    console.log(
      `LLM documentation check passed (${files.size} artifacts; llms.txt: ${files.get('llms.txt').length} bytes, llms-full.txt: ${files.get('llms-full.txt').length} bytes).`,
    );
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
