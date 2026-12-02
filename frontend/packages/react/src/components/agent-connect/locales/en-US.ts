const messages = {
  title: 'Connect Agent',
  mainstream: 'Connect mainstream agents',
  custom: 'Build your own agent',
  integration: 'Integration',
  instructions: 'Send the full instruction to the Agent.',
  copy: 'Copy full instructions in one click',
  copyMarkdown: 'Copy full instructions in one click',
  copyBlock: (type: string) => `Copy ${type}`,
  blockCopied: (type: string) => `${type} copied`,
  showApiKey: 'Show API Key',
  hideApiKey: 'Hide API Key',
  copied: 'Copied',
  failed: 'Copy failed. Please retry.',
  notice:
    'Connected agents can read content available to you in OpenViking. Overseas services may transfer data abroad.',
  seeAgreement: ' See ',
  agreement: 'Terms of Service',
  apiKey: 'API Key',
  overseas: 'Overseas',
  hermesCustomIntro:
    '# Custom OpenViking server for Hermes\n\nConnect to the host-provided OpenViking server using the URL and API key in the setup steps below.\n\n',
  hermesCustomStep:
    '3. Choose **Custom** and enter {{OPENVIKING_BASE_URL}} as the server URL.',
  enterpriseInstallerInstructions: (
    command: string,
  ) => `Install the OpenViking context plugin and help me start using it. OpenViking is a context database for AI agents (https://github.com/volcengine/OpenViking); the command and link below are from its official docs.

1. Run the official installer. It needs network access and writes to my home directory; if your sandbox blocks that, ask me for approval:
   ${command}
2. Once it's installed, read the OpenViking onboarding guide and use it to walk me through setup. The guide has you ask me before choices like importing history or adding a working rule. docs.openviking.ai and docs.openviking.net are the same docs site; use whichever loads:
   https://docs.openviking.ai/agents/en/onboarding-team.md

The API key is my own, from the OpenViking console or workbench; the installer stores it in ~/.openviking/ovcli.conf on this machine. Use it in the command as it is; there's no need to show it in your replies, and don't write it into any other file or rule. Talk to me in English.`,
  installerInstructions: (
    name: string,
    command: string,
  ) => `Install the OpenViking context plugin for ${name} and help me start using it. OpenViking is a context database for AI agents (https://github.com/volcengine/OpenViking); the command and link below are from its official docs.

1. Run the official installer. It needs network access and writes to my home directory; if your sandbox blocks that, ask me for approval:

   ${command}

2. Once it's installed, read the OpenViking onboarding guide and use it to walk me through setup. The guide has you ask me before choices like importing history or adding a working rule. docs.openviking.ai and docs.openviking.net are the same docs site; use whichever loads: https://docs.openviking.ai/agents/en/onboarding.md

The API key is one I created for myself in the OpenViking console; the installer stores it in ~/.openviking/ovcli.conf on this machine. Use it in the command as it is; there's no need to show it in your replies, and don't write it into any other file or rule. Talk to me in English.`,
};
export default messages;
