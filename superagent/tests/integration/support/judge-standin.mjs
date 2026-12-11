// Listen judge stand-in of the integration suite: the small model a group at
// level `smart` asks whether a quiet batch should wake the agent.
//
// Every instance names it as its `listenJudge` (api `chat`, an
// OpenAI-compatible /chat/completions). It is no model: it answers `notify`
// when the batch in the material it was sent (its <messages> block, not the
// <context> before it) holds one of the words a case put in `wakeOn`, and
// `ignore` otherwise, so a case judges the gate's mechanism and
// never a model's sense of relevance. What the judge is shown is kept in
// memory per request, for the case to check; the key is only compared.

import http from 'node:http';

// The key the Core sends. A dummy in a variable the deployment lets carry a
// judge key (deployment-config.cjs, LISTEN_JUDGE_KEY_ENV) and no harness
// signs in with, so no real key reaches the stand-in and no harness sees it.
export const JUDGE_KEY_ENV = 'DASHSCOPE_API_KEY';
export const JUDGE_KEY = 'sa-it-judge-key';
// What the stand-in gives as its reason: a case checks it never reaches the model.
export const JUDGE_REASON = 'judge stand-in verdict';

export async function startJudgeStandin() {
  const state = {
    wakeOn: new Set(),
    requests: [],   // { at, path, authorized, model, material, verdict }
  };
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
    const material = String(body?.messages?.find((message) => message.role === 'user')?.content ?? '');
    const batch = material.slice(material.lastIndexOf('<messages>'));
    const verdict = [...state.wakeOn].some((word) => batch.includes(word)) ? 'notify' : 'ignore';
    state.requests.push({
      at: Date.now(), path: request.url, authorized: request.headers.authorization === `Bearer ${JUDGE_KEY}`,
      model: body?.model ?? null, material, verdict,
    });
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { code: 'not_found', message: `no route ${request.method} ${request.url}` } }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      id: `chatcmpl-standin-${state.requests.length}`,
      object: 'chat.completion',
      model: body?.model ?? 'sa-it-judge',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ verdict, reason: `${JUDGE_REASON}: ${verdict}` }) } }],
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    state,
    // The manifest's agents[].listenJudge for an instance that asks this stand-in.
    listenJudge: { api: 'chat', model: 'sa-it-judge', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: JUDGE_KEY_ENV },
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}
