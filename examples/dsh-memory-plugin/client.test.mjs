import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

test("DSH shows only recalled attachments missing from this turn's answer", async () => {
  const manifest = JSON.parse(await readFile(new URL("./package.json", import.meta.url), "utf8"));
  const client = await readFile(new URL(manifest.exports["./client"], import.meta.url), "utf8");
  let render, hidden, selection = {};
  const slot = runInNewContext(client, { window: { __ModuleLoader__: { load: entry => entry } } });
  assert.equal(slot.id, manifest.name);
  slot.factory(() => ({ createElement: (tag, props, ...children) => ({ tag, children }) })).apply({
    effect() {},
    slots: {
      inject: (_, mount) => mount(),
      register: (spec, component) => {
        if (spec.name === "conversation.chat.markdown.fence") {
          assert.equal(spec.key, "ov-images");
          hidden = component;
          return;
        }
        assert.equal(spec.name, "conversation.chat.turnTail");
        render = component;
      },
    },
    uiConversation: { imageUrl: (session, ref) => [session, ref] },
  });

  const image = char => ({ type: "image", attachment: { attachmentId: "sha256:" + char.repeat(64) } });
  const context = (kind, ...content) => ({ kind: "context", data: { source: { kind, form: "recall" }, content } });
  const a = image("a"), b = image("b");
  const answer = { kind: "text", text: "A text-only reply." };
  const nodes = [
    context("plugin:openviking-memory", image("c")),
    context("plugin:other", image("d")),
    context("plugin:openviking-memory", { type: "text" }, a, b, a),
    { kind: "assistant-step", data: { blocks: [answer] } },
  ];
  const chat = { nodes: new Map(nodes.entries()), locations: { getTurn: turn => turn === 2 ? [1, 2, 3] : [] } };
  const show = () => render({
    sessionId: "session", turn: { turn: 2 }, useChat: select => select(chat), t: key => key,
    useProjection: name => name === "openvikingImages" ? selection : undefined,
    renderFactorySlot: (name, props) => ({ name, ...props }),
  });
  const gallery = show();
  assert.equal(gallery.name, "conversation.images.content");
  assert.deepEqual([...gallery.images], [a, b]);
  assert.deepEqual(gallery.loadImage(a.attachment), ["session", a.attachment]);
  answer.text = `![first](</attachments/aa/${"a".repeat(64)}>)`;
  assert.deepEqual([...show().images], [b]);
  answer.text += `\n![second](/attachments/bb/${"b".repeat(64)})`;
  assert.equal(show(), null);

  assert.equal(hidden(), null);
  answer.text = "Only the selected original should be visible.";
  chat.nodes.set(2, { kind: "tool-call", data: {
    root: { kind: "tool-result", name: "mcp__openviking__read", content: [a, b] },
  } });
  assert.equal(show(), null);
  selection = { 2: [] };
  assert.deepEqual(show(), { tag: "small", children: ["unavailable"] });
  selection = { 1: [a.attachment], 2: [b.attachment, b.attachment] };
  const displayed = show().images;
  assert.equal(displayed.length, 1);
  assert.deepEqual(displayed[0].attachment, b.attachment);
});
