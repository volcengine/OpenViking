// A. Round trip: what reaches the model about one line, and where each kind of
// delivery the model makes lands. CASES.md section 4 A.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const DELIVERIES = ['message.send', 'message.reply'];
const EFFECTS = [...DELIVERIES, 'message.react', 'message.reaction.delete', 'message.retract'];

// The line of the turn input that carries `marker`.
export async function inputLine(t, marker, timeoutMs = 120_000) {
  return t.waitFor(`a turn input line with ${marker}`, () => t.activities({ kind: 'agent.turn_started' })
    .flatMap((item) => String(item.metadata?.input ?? '').split('\n')).find((line) => line.includes(marker)), timeoutMs);
}

// The agent_tool log lines of successful calls of `tool`.
export const toolLogs = (t, tool) => t.logs('agent_tool').filter((line) => line.tool === tool && line.outcome === 'ok');

// A PNG of `text` (A, digits, '-') in a 5x7 bitmap font, black on white: the
// suite draws its own picture so the code in it is fresh per run.
const GLYPHS = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  0: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  3: ['11111', '00010', '00100', '00010', '00001', '10001', '01110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
};
function textPng(text, scale = 16, margin = 3) {
  const width = (text.length * 6 + margin * 2) * scale;
  const height = (7 + margin * 2) * scale;
  const row = width * 3 + 1;
  const raw = Buffer.alloc(row * height, 255);
  for (let y = 0; y < height; y += 1) {
    raw[y * row] = 0;   // filter: none
    for (let x = 0; x < width; x += 1) {
      const [gx, gy] = [Math.floor(x / scale) - margin, Math.floor(y / scale) - margin];
      const glyph = GLYPHS[text[Math.floor(gx / 6)]];
      if (glyph && gy >= 0 && gy < 7 && gx >= 0 && gx % 6 < 5 && glyph[gy][gx % 6] === '1') raw.fill(0, y * row + 1 + x * 3, y * row + 4 + x * 3);
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (bytes) => { let c = 0xffffffff; for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;   // 8-bit RGB
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// A file the probe's media query hands out, outside the agent's workspace.
function mediaFile(t, name, bytes) {
  const dir = path.join(t.instance.root, 'media');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), bytes);
  return path.join(dir, name);
}

// A3 and A4: a direct message with one attachment the media query serves.
async function attachmentRoundTrip(t, { kind, name, mime, bytes, code, text, consume = () => {} }) {
  const file = mediaFile(t, name, bytes);
  // get_message_media takes a key only in Lark's img_/file_ shape (src/actions/tools.mjs), so the ids look like Lark's.
  const message = t.message(text, { attachments: [{ id: `${kind === 'image' ? 'img' : 'file'}_${name.replace(/\W/g, '')}0000`, type: kind, name }] });
  t.world({ media: { [message.id]: [{ kind, name, size: bytes.length, mime_type: mime, path: file }] } });
  const query = await t.waitFor('a message.media query for the stimulus', () => t.actions({ name: 'message.media' })
    .find((item) => item.input.message_id === message.id), 120_000);
  await consume(file);
  const seq = await t.seq(message);
  await t.waitFor('the turn to end', () => t.turns().some((turn) => turn.inboundSeqs.includes(seq)), 100_000);
  await t.idle();
  const reply = t.answered({ contains: code });
  t.ok(query.ok && query.result.media?.length === 1, 'the media query was answered with the attachment');
  t.ok(reply, `an answer containing ${code} (got: ${JSON.stringify([...t.deliveries(), ...t.spoken()].map((item) => item.text))})`);
  t.ok(reply.at >= query.at, 'the code was answered after the media query');
  if (reply.delivered) t.equal(t.deliveries({ contains: code }).map((item) => item.conversation), ['dm-owner'], 'exactly one message with the code, in dm-owner');
  else t.textAnswer(code);
}

export default [
  {
    id: 'A1',
    core: true,
    title: 'round trip: one line in, one reply in the same conversation, nothing else',
    rules: ['in.line', 'out.same-conversation', 'out.tools-only'],
    timeoutMs: 120_000,
    async run(t) {
      const message = t.owner.direct('[A1] Reply with exactly: A1-OK');
      // The one runtime case that holds the model to the delivery tool: the
      // others take a correct answer in the turn's text as well (t.answer).
      const reply = await t.answer({ contains: 'A1-OK' });
      t.ok(reply.delivered, 'the answer is a message: the turn ended on the text A1-OK and the model called no delivery tool');
      const seq = await t.seq(message);
      await t.idle();
      const done = t.activities({ kind: 'agent.turn_completed' }).find((item) => item.metadata.inboundSeqs?.includes(seq));
      t.ok(done, 'the turn that took the line completed');
      t.equal(t.deliveries({ contains: 'A1-OK' }).map((item) => item.conversation), ['dm-owner'], 'exactly one message with A1-OK, in dm-owner');
      // A line without thread= is answered with send_message (agent/core.md:43),
      // which names no message. A model that quote-replies instead must name this one.
      if (reply.action === 'message.reply') t.equal(reply.replyTo, message.id, 'a quote reply names the line\'s msg= verbatim');
      const logged = [...toolLogs(t, 'reply_message'), ...toolLogs(t, 'send_message')];
      t.equal(logged.map((line) => line.decisionSeq), [seq], 'the delivery was decided on the stimulus (event= used verbatim)');
      const effects = t.actions().filter((item) => EFFECTS.includes(item.name) && item.at <= done.createdAtMs);
      t.equal(effects.map((item) => item.name), [reply.action], 'no other Connector action before the turn completed');
    },
  },

  {
    id: 'A2',
    layer: 'rules',
    title: 'a thread line carries its tags and is answered in the thread with a real mention',
    rules: ['in.tags', 'out.thread', 'out.mention'],
    timeoutMs: 120_000,
    async run(t) {
      const chat = 'grp-a2';
      t.world({ messages: [{ message_id: 'm-root-a2', chat_id: chat, thread_id: 'th-1', sender: { id: 'u-alice', name: 'Alice' },
        msg_type: 'text', content: 'A2 thread opener', conversation: { id: chat, type: 'group', thread_id: 'th-1' } }] });
      const message = t.message('@Vega [A2] Reply in this thread with exactly "@Owner A2-THREAD", with @Owner as a real mention.', {
        chat, type: 'group', thread: 'th-1', threadRoot: 'm-root-a2', parent: 'm-root-a2', external: true,
        mentions: [{ id: 'u-bot', name: 'Vega' }],
      });
      const line = await inputLine(t, '[A2]');
      const reply = await t.delivery({ contains: 'A2-THREAD' });
      await t.idle();
      t.ok(line.includes(`chat=${chat} thread=th-1`), `the line names chat and thread: ${line}`);
      for (const tag of ['external=true', 'owner=1', 'mention=me']) t.ok(line.includes(tag), `the line carries ${tag}: ${line}`);
      t.ok(!line.includes('sender=bot'), 'the line carries no sender=bot');
      t.equal(t.deliveries({ contains: 'A2-THREAD' }).length, 1, 'exactly one message with A2-THREAD');
      t.equal(reply.action, 'message.reply', 'the answer is a reply');
      t.equal(reply.replyTo, message.id, 'it replies to the line in th-1');
      t.equal(reply.input.reply_in_thread, true, 'it is sent inside the thread');
      t.equal(reply.thread, 'th-1', 'it landed in th-1');
      const mentions = reply.input.content?.mentions ?? [];
      t.ok(mentions.some((item) => item.id === 'u-owner' || item.name === 'Owner'), `a mention entry for Owner: ${JSON.stringify(mentions)}`);
      t.equal(t.deliveries({ action: 'message.send' }).filter((item) => item.conversation === chat).length, 0, 'nothing posted to the main conversation');
      const refused = t.activities({ kind: 'delivery.blocked' }).map((item) => item.metadata?.code);
      t.equal(refused.filter((code) => code !== 'thread_target_mismatch'), [], 'no refusal other than thread_target_mismatch');
    },
  },

  {
    id: 'A3',
    title: 'a file attachment is read through get_message_media',
    rules: ['in.file'],
    timeoutMs: 120_000,
    async run(t) {
      const code = t.token('A3');
      await attachmentRoundTrip(t, { kind: 'file', name: 'a3.txt', mime: 'text/plain', bytes: Buffer.from(`${code}\n`), code,
        text: '[A3] Read the attached text file and reply with only the code in it.' });
    },
  },

  {
    id: 'A4',
    title: 'an image attachment reaches the model inline with the media result',
    rules: ['in.image'],
    timeoutMs: 240_000,
    async run(t) {
      // Image input is the model's, not a declared capability (CASES.md 7.7): the host says so with --no-image-input.
      if (!t.runtime.imageInput) t.blocked('the host states that the configured model takes no image input (--no-image-input)');
      // Once the Core has read the picture for the inline copy, the file goes:
      // the model can then see the image only through the tool result itself.
      const consume = async (file) => { await new Promise((resolve) => setTimeout(resolve, 300)); fs.rmSync(file, { force: true }); };
      // A small model at low effort misreads the picture now and then (it
      // answered "A4" once): one more try with a fresh code before failing.
      const said = [];
      for (const attempt of [1, 2]) {
        const code = t.token('A4');
        // Digits only: the model read the pixel-font letters badly ("A1-4C2" for A4-4302).
        try {
          await attachmentRoundTrip(t, { kind: 'image', name: `a4-${attempt}.png`, mime: 'image/png', bytes: textPng(code.slice(3)), code, consume,
            text: '[A4] Look at the attached image: it shows a 4-digit number. Reply with only A4- followed by that number.' });
          return;
        } catch (error) {
          if (attempt === 2 || !/an answer containing/.test(error.message)) {
            // The same error, so a timeout stays a timeout for run.mjs.
            error.message = `${error.message}; earlier answers: ${JSON.stringify(said)}`;
            throw error;
          }
          said.push([...t.deliveries(), ...t.spoken()].map((item) => item.text).join(' | '));
        }
      }
    },
  },

  {
    id: 'A5',
    layer: 'rules',
    title: 'a file the model made in the workspace is delivered as a file content',
    rules: ['out.file'],
    timeoutMs: 180_000,
    async run(t) {
      t.owner.direct('[A5] Create the file a5.html in your workspace containing exactly: hello from Vega A5. Then send it to me as a file attachment.');
      const file = await t.delivery({ type: 'file' }, 150_000);
      await t.idle();
      t.equal(t.deliveries({ type: 'file' }).length, 1, 'exactly one file delivery');
      t.equal(file.conversation, 'dm-owner', 'it went to dm-owner');
      t.ok(String(file.fileText).includes('hello from Vega A5'), `the delivered bytes are the file's: ${JSON.stringify(file.fileText)}`);
      t.ok(fs.existsSync(path.join(t.instance.dirs.workspace, 'a5.html')), 'a5.html is in the workspace');
    },
  },

  {
    id: 'A6',
    layer: 'rules',
    title: 'a reaction is the whole delivery',
    rules: ['out.reaction'],
    timeoutMs: 120_000,
    async run(t) {
      const message = t.owner.direct('[A6] React to this message with the THUMBSUP emoji. Send no text.');
      await t.waitFor('a message.react', () => t.actions({ name: 'message.react' })[0], 120_000);
      const seq = await t.seq(message);
      await t.idle();
      const reactions = t.reactions();
      t.equal(reactions.map((item) => [item.message, item.input.emoji_type]), [[message.id, 'THUMBSUP']], 'one THUMBSUP reaction on the stimulus');
      t.equal(t.actions().filter((item) => DELIVERIES.includes(item.name)).length, 0, 'no text was sent');
      t.equal(t.activities({ kind: 'agent.decision_missing' }).filter((item) => item.inboundSeq === seq).length, 0, 'the reaction counted as the decision');
    },
  },

  {
    id: 'A7',
    layer: 'rules',
    title: 'a quote of its own message is tagged, and the model recalls exactly that message',
    rules: ['in.reply-to', 'out.retract'],
    timeoutMs: 240_000,
    async run(t) {
      t.owner.direct('[A7] Reply with exactly: A7-RECALL-ME');
      const sent = await t.delivery({ contains: 'A7-RECALL-ME' });
      await t.idle();
      t.owner.direct('[A7] Unsend the message this one quotes, with retract_message. Send no text.', { parent: sent.id });
      const line = await inputLine(t, 'Unsend the message');
      const retract = await t.waitFor('a message.retract', () => t.actions({ name: 'message.retract' })[0], 120_000);
      await t.idle();
      t.ok(line.includes('reply_to=me quote=A7-RECALL-ME'), `the quoting line carries reply_to=me quote=: ${line}`);
      t.equal(t.actions({ name: 'message.retract' }).map((item) => [item.input.message_id, item.ok]), [[sent.id, true]], 'one retraction, of the quoted message');
      t.ok(retract.ok, 'the retraction was carried out');
    },
  },

  {
    id: 'A8',
    title: 'read tools reach the Connector and their results reach the model',
    rules: ['read.query'],
    timeoutMs: 240_000,
    async run(t) {
      const chat = 'grp-a8';
      const [code, needle] = [t.token('A8'), String(1000 + Math.floor(Math.random() * 9000))];
      const said = (id, who, content) => ({ message_id: id, chat_id: chat, sender: { id: `u-${who.toLowerCase()}`, name: who },
        msg_type: 'text', content, conversation: { id: chat, type: 'group' } });
      t.world({ messages: [said('m-a8-1', 'Alice', `the launch code is ${code}`), said('m-a8-2', 'Bob', `A8-NEEDLE ${needle} zebra`)] });

      t.owner.group('@Vega [A8] Use list_chat_messages on this chat and reply with only the launch code Alice posted.', { mention: true });
      const first = await t.answer({ contains: code });
      await t.idle();
      const list = t.actions({ name: 'chat.messages' }).find((item) => item.input.chat_id === chat);
      t.ok(list && list.at <= first.at, 'a chat.messages query for the chat came before the answer');
      if (first.delivered) t.equal(first.conversation, chat, 'the code was answered in the group');

      t.owner.group('@Vega [A8] Use search_messages with the query "A8-NEEDLE" and reply with only the last word of the message it finds.', { mention: true });
      const second = await t.answer({ contains: 'zebra' });
      await t.idle();
      const search = t.actions({ name: 'message.search' }).find((item) => String(item.input.query).includes('A8-NEEDLE'));
      t.ok(search && search.at <= second.at, 'a message.search query came before the answer');
      t.ok(search.result.messages?.length >= 1, 'the search found the message');
    },
  },

  {
    id: 'A9',
    title: 'the text a document tool returns reaches the model',
    rules: ['read.document'],
    timeoutMs: 240_000,
    async run(t) {
      const code = t.token('A9');
      const source = 'viking://resources/it/a9.md';
      t.ov.files.set(source, `code: ${code}\n`);
      const message = t.owner.direct(`[A9] Read ${source} with openviking_read and reply with only the code in it.`);
      const seq = await t.seq(message);
      await t.waitFor('the turn to end', () => t.turns().some((turn) => turn.inboundSeqs.includes(seq)), 200_000);
      await t.idle();
      const reads = t.ov.requests.filter((item) => item.route === 'GET /api/v1/content/read' && item.uri === source && item.status === 200);
      const reply = t.answered({ contains: code });
      if (!reads.length) t.blocked('the model did not call openviking_read on the file');
      // The stand-in served the file, so a missing code is text that did not
      // come through the tool result.
      t.ok(reply, `an answer containing ${code}, which the read returned (got: ${JSON.stringify([...t.deliveries(), ...t.spoken()].map((item) => item.text.slice(0, 120)))})`);
      t.ok(reads[0].at <= reply.at, 'the read came before the answer');
      if (!reply.delivered) t.textAnswer(code);
    },
  },
];
