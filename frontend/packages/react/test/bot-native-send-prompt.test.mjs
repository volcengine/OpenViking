import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const load = (name) =>
  import(pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, `${name}.js`)));
const { createOvClient } = await load('bot-client');
const { createNativeBotService } = await load('bot-service');
const { draftParts } = await load('console-draft-parts');

test('both native send paths carry the same prompt the bubble shows', async () => {
  const bodies = [];
  const client = createOvClient({
    baseURL: 'https://demo.invalid',
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      // `stream` reads SSE; `steer` reads one JSON acknowledgement.
      return String(url).includes('/steer')
        ? Response.json({ accepted: true })
        : new Response('data: {"type":"complete"}\n\n', {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
    },
  });
  const service = createNativeBotService(client, {});
  // A directory-only draft: no question typed.
  const draft = {
    text: '',
    attachments: [],
    references: [
      {
        uri: 'viking://user/default/memories/notes',
        name: 'notes',
        type: 'directory',
      },
    ],
  };
  const shown = draftParts(draft)
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('');
  const signal = new AbortController().signal;
  // First send and a follow-up both go through stream.
  for await (const _ of service.stream({ sessionId: 's', ...draft }, signal)) {
    // Drain the stream; the request body is what this test checks.
  }
  // Steering is the other entry that builds the same request body; it must be
  // accepted, not merely attempted.
  const ack = await service.steer?.({ sessionId: 's', ...draft }, signal);
  assert.deepEqual(
    ack,
    { accepted: true },
    'the steer request must be accepted',
  );
  assert.ok(bodies.length >= 2, 'both send paths must have issued a request');
  for (const body of bodies) assert.equal(body.message, shown);
  assert.match(shown, /先询问用户意图，不自行执行操作/);
});
