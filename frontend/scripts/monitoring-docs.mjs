import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { format, resolveConfig } from 'prettier';
const root = new URL(
  '../packages/react/src/client/monitoring/',
  import.meta.url,
);
const catalog = JSON.parse(
  await readFile(new URL('catalog.json', root), 'utf8'),
);
const retiredOwners = new Set([
  'ContextPicker',
  'ExperienceDashboard',
  'FileBrowserActionBar',
  'ScopeSelector',
  'ScopeSwitcher',
  'WikiDashboard',
]);
const retiredEntries = catalog.filter((entry) =>
  retiredOwners.has(entry.owner),
);
if (retiredEntries.length > 0) {
  throw new Error(
    `Monitoring catalog contains retired component owners: ${retiredEntries
      .map((entry) => entry.owner)
      .join(', ')}`,
  );
}
const profiles = new Map();
for (const file of ['views.ts', 'transport.ts', 'poll.ts', 'fault.ts']) {
  const source = await readFile(new URL(file, root), 'utf8');
  for (const match of source.matchAll(
    /export type (\w+) = ([\s\S]*?)(?=\nexport type |$)/g,
  ))
    profiles.set(match[1], match[2].trim());
}
const groups = {
  render: ['渲染异常', 'Render failures'],
  resource: ['代码与可视资源', 'Code and visual resources'],
  request: ['前端请求', 'Frontend requests'],
  stream: ['流连接与读取', 'Stream connection and reading'],
  poll: ['后台轮询', 'Background polling'],
  operation: ['区块与正文处理', 'Block and content processing'],
};
const names = catalog.map(({ name }) => name);
const eventMap = await readFile(new URL('events.ts', root), 'utf8');
const declarations = await Promise.all(
  [...eventMap.matchAll(/from '\.\/(events-[\w-]+)\.js'/g)].map(([, file]) =>
    readFile(new URL(`${file}.ts`, root), 'utf8'),
  ),
);
const declared = declarations.flatMap((source) =>
  [...source.matchAll(/readonly\s+(\w+)\s*:\s*Spec</g)].map(([, name]) => name),
);
if (
  new Set(names).size !== names.length ||
  names.length !== declared.length ||
  declared.some((name) => !names.includes(name))
)
  throw new Error('Monitoring catalog must match the closed event map exactly');
const start = '{/* monitoring-events:start */}',
  end = '{/* monitoring-events:end */}';
const code = (text) =>
  '`' +
  String(Array.isArray(text) ? text.join(' | ') : text).replaceAll('|', '\\|') +
  '`';
for (const lang of ['zh', 'en']) {
  const url = new URL(
    `../docs/docs/${lang}/guide/monitoring-events.mdx`,
    import.meta.url,
  );
  const path = fileURLToPath(url);
  const original = await readFile(path, 'utf8');
  const parts = Object.entries(groups).map(([key, titles]) => {
    const rows = catalog
      .filter((entry) => entry.group === key)
      .map((entry) => {
        if (!profiles.has(entry.profile))
          throw new Error(`Unknown profile: ${entry.profile}`);
        const region =
          entry.region ?? (lang === 'zh' ? '所属组件区域' : 'Owned region');
        const fields = `[${code(entry.profile)}](#${entry.profile.toLowerCase()})`;
        return `| <span id="${entry.name}" />${code(entry.name)}<br />${code(entry.owner)} · ${code(region)} | ${entry[lang]}<br />params · ${fields} |`;
      });
    const header =
      lang === 'zh'
        ? '事件与来源 | 触发条件与字段'
        : 'Event and source | When it fires and fields';
    return `## ${titles[lang === 'zh' ? 0 : 1]}\n\n| ${header} |\n| --- | --- |\n${rows.join('\n')}`;
  });
  const links = Object.values(groups).map((titles) => {
    const title = titles[lang === 'zh' ? 0 : 1];
    return `[${title}](#${title.toLowerCase().replaceAll(' ', '-')})`;
  });
  const source =
    lang === 'zh'
      ? '事件名下方依次列出 `source.component` 与 `region`。选择字段组名称查看 `params` 的类型。'
      : 'Each event is followed by `source.component` and `region`. Select the field group to see the type of `params`.';
  parts.unshift(links.join(' · '), source);
  parts.push(
    lang === 'zh'
      ? '## params 字段组\n\n`Ready` 包含 `durationMs`（毫秒）和 `visibility`。`Fault` 包含 `errorKind`、配对的 `code`、`observedAt`、`incidentId`、`faultRole`、`causeEventId`、`elapsedMs` 和 `traceSnapshot`。公共字段含义见[前端监控](./monitoring)。'
      : '## params field groups\n\n`Ready` contains `durationMs` in milliseconds and `visibility`. `Fault` contains `errorKind`, its matching `code`, `observedAt`, `incidentId`, `faultRole`, `causeEventId`, `elapsedMs` and `traceSnapshot`. See [frontend monitoring](./monitoring) for shared fields.',
  );
  for (const [name, definition] of profiles)
    parts.push(`### ${name}\n\n\`\`\`ts\n${definition}\n\`\`\``);
  const first = original.indexOf(start),
    last = original.indexOf(end);
  if (first < 0 || last < first) throw new Error(`Missing markers: ${path}`);
  const next = await format(
    original.slice(0, first) +
      start +
      '\n\n' +
      parts.join('\n\n') +
      '\n\n' +
      original.slice(last),
    { ...(await resolveConfig(path)), filepath: path },
  );
  if (next !== original) {
    if (process.argv.includes('--check')) {
      console.error(`Stale monitoring catalogue: ${path}`);
      process.exitCode = 1;
    } else await writeFile(path, next);
  }
}
