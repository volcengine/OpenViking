const item = (id, name, overrides) => ({
  id,
  name,
  icon: { file: `${id}.svg` },
  description: `${name} description`,
  markdown:
    'Run the following:\n\n```bash\nov --url {{OPENVIKING_BASE_URL}} --key {{OPENVIKING_API_KEY}}\n```',
  tags: [],
  guides: [],
  ...overrides,
});

const guide = (id, label) => ({
  id,
  label,
  markdown: item(id, label).markdown,
});

export function agentConnectCatalog(lang) {
  return {
    version: 1,
    installerCommand: `curl -fsSL https://openviking.ai/install | bash -s -- --yes --with-dependencies --lang ${lang} --harness {{harness}},cli --url {{baseUrl}} --api-key {{apiKey}}`,
    labels: {
      installerInstructions: 'Install for {{name}}:\n\n{{command}}',
      enterpriseInstallerInstructions: 'Install for your team:\n\n{{command}}',
    },
    mainstream: [
      item('claude-code', 'Claude Code', { installerHarness: 'claude' }),
      item('codex', 'Codex', {
        detailIcon: { file: 'codex-detail.svg' },
        installerHarness: 'codex',
      }),
      item('hermes', 'Hermes'),
      item('deerflow', 'DeerFlow', {
        guides: [guide('memory', 'MemoryManager'), guide('mcp', 'MCP')],
      }),
      item('doubao', 'Doubao Work', {
        markdown: 'Configure the connector with `{{OPENVIKING_API_KEY}}`.',
      }),
    ],
    custom: [
      item('mcp', 'MCP', { icon: { file: 'mcp.svg', monochrome: true } }),
      item('cli', 'CLI', {
        guides: [guide('human', 'Manual'), guide('agent', 'Agent')],
      }),
      item('api', 'API'),
      item('sdk', 'SDK'),
    ],
  };
}

export function catalogResponse(url) {
  return Response.json(
    agentConnectCatalog(new URL(url).pathname.split('/')[2]),
  );
}

export function mockAgentConnectCatalog(t) {
  return t.mock.method(globalThis, 'fetch', async (url) =>
    catalogResponse(url),
  );
}
