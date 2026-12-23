// Messages and the tool channel: what reaches the model about one line, what
// a read tool brings back, and that an answer lands. CASES.md section 4, M.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const DELIVERIES = ['message.send', 'message.reply'];
const EFFECTS = [...DELIVERIES, 'message.react', 'message.reaction.delete', 'message.retract'];

// The agent_tool log lines of successful calls of `tool`.
const toolLogs = (t, tool) => t.logs('agent_tool').filter((line) => line.tool === tool && line.outcome === 'ok');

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

// M2 and M3: a direct message with one attachment the media query serves.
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
    id: 'M1C',
    title: 'round trip: one line in, one reply in the same conversation, nothing else',
    rules: ['in.line', 'out.same-conversation', 'out.tools-only'],
    timeoutMs: 120_000,
    async run(t) {
      const message = t.owner.direct('[M1C] Reply with exactly: M1C-OK');
      // The one runtime case that holds the model to the delivery tool: the
      // others take a correct answer in the turn's text as well (t.answer).
      const reply = await t.answer({ contains: 'M1C-OK' });
      t.ok(reply.delivered, 'the answer is a message: the turn ended on the text M1C-OK and the model called no delivery tool');
      const seq = await t.seq(message);
      await t.idle();
      const done = t.activities({ kind: 'agent.turn_completed' }).find((item) => item.metadata.inboundSeqs?.includes(seq));
      t.ok(done, 'the turn that took the line completed');
      t.equal(t.deliveries({ contains: 'M1C-OK' }).map((item) => item.conversation), ['dm-owner'], 'exactly one message with M1C-OK, in dm-owner');
      // A line without thread= is answered with send_message (agent/mechanisms.md:18),
      // which names no message. A model that quote-replies instead must name this one.
      if (reply.action === 'message.reply') t.equal(reply.replyTo, message.id, 'a quote reply names the line\'s message_id= verbatim');
      const logged = [...toolLogs(t, 'reply_message'), ...toolLogs(t, 'send_message')];
      t.equal(logged.map((line) => line.decisionSeq), [seq], 'the delivery was decided on the stimulus (event= used verbatim)');
      const effects = t.actions().filter((item) => EFFECTS.includes(item.name) && item.at <= done.createdAtMs);
      t.equal(effects.map((item) => item.name), [reply.action], 'no other Connector action before the turn completed');
    },
  },

  {
    id: 'M2',
    title: 'a file attachment is read through get_message_media',
    rules: ['in.file'],
    timeoutMs: 120_000,
    async run(t) {
      const code = t.token('M2');
      await attachmentRoundTrip(t, { kind: 'file', name: 'm2.txt', mime: 'text/plain', bytes: Buffer.from(`${code}\n`), code,
        text: '[M2] Read the attached text file and reply with only the code in it.' });
    },
  },

  {
    id: 'M3',
    title: 'an image attachment reaches the model inline with the media result',
    rules: ['in.image'],
    timeoutMs: 240_000,
    async run(t) {
      // Image input is the model's, not a declared capability (CASES.md 7.7): the host says so with --no-image-input.
      if (!t.runtime.imageInput) t.blocked('the host states that the configured model takes no image input (--no-image-input)', 'host');
      // Once the Core has read the picture for the inline copy, the file goes:
      // the model can then see the image only through the tool result itself.
      const consume = async (file) => { await new Promise((resolve) => setTimeout(resolve, 300)); fs.rmSync(file, { force: true }); };
      // A small model at low effort misreads the picture now and then (it
      // answered "M3" once): one more try with a fresh code before failing.
      const said = [];
      for (const attempt of [1, 2]) {
        const code = t.token('M3');
        // Digits only: the model read the pixel-font letters badly.
        try {
          await attachmentRoundTrip(t, { kind: 'image', name: `m3-${attempt}.png`, mime: 'image/png', bytes: textPng(code.slice(3)), code, consume,
            text: '[M3] Look at the attached image: it shows a 4-digit number. Reply with only M3- followed by that number.' });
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
    id: 'M4',
    title: 'read tools reach the Connector and their results reach the model',
    rules: ['read.query'],
    timeoutMs: 240_000,
    async run(t) {
      const chat = 'grp-m4';
      const [code, needle] = [t.token('M4'), String(1000 + Math.floor(Math.random() * 9000))];
      const said = (id, who, content) => ({ message_id: id, chat_id: chat, sender: { id: `u-${who.toLowerCase()}`, name: who },
        msg_type: 'text', content, conversation: { id: chat, type: 'group' } });
      t.world({ messages: [said('m-m4-1', 'Alice', `the launch code is ${code}`), said('m-m4-2', 'Bob', `M4-NEEDLE ${needle} zebra`)] });

      t.owner.group('@Vega [M4] Use messages with action="chat" on this chat and reply with only the launch code Alice posted.', { mention: true });
      const first = await t.answer({ contains: code });
      await t.idle();
      const list = t.actions({ name: 'chat.messages' }).find((item) => item.input.chat_id === chat);
      t.ok(list && list.at <= first.at, 'a chat.messages query for the chat came before the answer');
      if (first.delivered) t.equal(first.conversation, chat, 'the code was answered in the group');

      t.owner.group('@Vega [M4] Use messages with action="search" and query="M4-NEEDLE" and reply with only the last word of the message it finds.', { mention: true });
      const second = await t.answer({ contains: 'zebra' });
      await t.idle();
      const search = t.actions({ name: 'message.search' }).find((item) => String(item.input.query).includes('M4-NEEDLE'));
      t.ok(search && search.at <= second.at, 'a message.search query came before the answer');
      t.ok(search.result.messages?.length >= 1, 'the search found the message');
    },
  },

  {
    id: 'M5',
    title: 'the text a document tool returns reaches the model',
    rules: ['read.document'],
    timeoutMs: 240_000,
    async run(t) {
      const code = t.token('M5');
      const source = 'viking://resources/it/m5.md';
      t.ov.files.set(source, `code: ${code}\n`);
      const message = t.owner.direct(`[M5] Read ${source} with openviking_read and reply with only the code in it.`);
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
