// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import os from 'node:os';
import { spawn, spawnDetached, terminateProcessTree } from './platform/index.mjs';
import { sanitizeCodexEnv } from './codex-runtime.mjs';
import { JsonRpcPeer } from './runtime/jsonrpc-peer.mjs';

// A read-only sandbox alone still permits commands. Only send the input
// after the server confirms an ephemeral thread limited to our empty tool set.
export async function codexText(config, model, instructions, text, signal, launch = spawn) {
  const env = sanitizeCodexEnv(process.env, '', null, config);
  for (const key of Object.keys(env)) {
    if (/^(?:PERSONAL_AGENT_|LISTEN_JUDGE_|LARKSUITE_|FEISHU_|LARK_|OPENVIKING_)/i.test(key)) delete env[key];
  }
  const cwd = os.tmpdir();
  const args = ['app-server', '--listen', 'stdio://', '-c', 'mcp_servers={}', '-c', 'plugins={}',
    '-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'features.hooks=false', '-c', 'features.memories=false',
    '-c', 'web_search="disabled"', '-c', 'check_for_update_on_startup=false', '-c', 'analytics.enabled=false'];
  signal.throwIfAborted();
  const child = launch(config.codexBin || 'codex', args, {
    env, cwd, windowsHide: true, detached: spawnDetached, stdio: ['pipe', 'pipe', 'ignore'],
  });
  let peer;
  try {
    return await new Promise(resolve => {
      let done = false, threadId, answer;
      const finish = (result = null) => { done = true; resolve(result); };
      const fail = () => finish();
      signal.addEventListener('abort', fail, { once: true });
      peer = new JsonRpcPeer({
        label: 'direct-text', envelope: ({ jsonrpc, ...frame }) => frame,
        write: line => child.stdin.write(line), onOverflow: fail,
        onMessage({ id, method, params }) {
          if (done) return;
          if (id !== undefined) return fail();
          if (!threadId || params?.threadId !== threadId) return;
          const item = params.item;
          if (method === 'item/started' || method === 'item/completed') {
            if (!['userMessage', 'reasoning', 'agentMessage'].includes(item?.type)) return fail();
            if (method === 'item/completed' && item.type === 'agentMessage' && item.phase !== 'commentary') answer = item.text;
          }
          if (method === 'turn/completed') finish(params.turn?.status === 'completed' ? answer : null);
        },
      });
      child.on('error', fail).on('close', fail);
      child.stdin.on('error', fail);
      child.stdout.on('error', fail).setEncoding('utf8').on('data', chunk => { if (!done) peer.read(chunk); });
      async function run() {
        await peer.request('initialize', {
          clientInfo: { name: 'ov-superagent-text', version: '1' }, capabilities: { experimentalApi: true },
        });
        if (done) return;
        peer.notify('initialized', {});
        const start = await peer.request('thread/start', {
          ephemeral: true, isolatedDynamicTools: true, dynamicTools: [], environments: [],
          approvalPolicy: 'never', sandbox: 'read-only', cwd, ...(model && { model }), allowProviderModelFallback: false,
          baseInstructions: instructions, developerInstructions: 'Only output the answer as plain text.',
        });
        if (done || start?.isolatedDynamicTools !== true || start.thread?.ephemeral !== true
            || !start.thread.id || start.instructionSources?.length || !start.model || (model && start.model !== model)) return fail();
        threadId = start.thread.id;
        await peer.request('turn/start', { threadId, model: start.model, input: [{ type: 'text', text }] });
      }
      run().catch(fail);
    });
  } finally {
    peer?.close(new Error('direct reply ended'));
    child.stdin.end();
    terminateProcessTree(child, 'SIGKILL');
  }
}
