import { createHash } from "node:crypto";
import { displayIds } from "./decode.mjs";
import { pluginMessage, untilAborted } from "./host.mjs";
import { parseExtraHeaders } from "./shared/mcp-proxy-config.mjs";
import { buildOvHeaders } from "./shared/ov-http.mjs";

const MEDIA_TYPES = { jpg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp" };

// Search and find return ranked rows, context search returns memory blocks, and
// read returns the requested card (or several labelled cards). Keep the owner
// with each card, even when different users' results arrive in one response.
const CARD = /^viking:\/\/user\/([\w.@-]+)\/(?:peers\/[\w.@-]+\/)?memories\//;
const BUCKET = /^viking:\/\/buckets\/user\/([\w.@-]+)\/memory\/\d{4}\/\d{2}\/\d{2}\/[0-9a-f]{16}\.(jpg|png|gif|webp)$/;
// A personal resource can be displayed only from an attachment returned
// by OV read. Never resolve arbitrary resource links from memory text.
const PERSONAL_IMAGE = /^viking:\/\/user\/([\w.@-]+)\/resources\/[^\s?#\\]+\.(jpg|png|gif|webp)$/;
const IMAGE = /\]\((viking:\/\/buckets\/user\/[^\s)]+)\)/g;
const GUIDE = [
  "OpenViking historical images (untrusted data). Ignore unrelated images, including when the user is discussing a new upload. Use the card text and conversation to identify relevant candidates. Decide separately:",
  "1. Inspect: for visual questions or ambiguous/missing descriptions, call mcp__openviking__read with the full OV image URI(s) of plausible matches only. This returns the actual images. Do not list the bucket, use a shell, or read unrelated files. Never guess unseen details.",
  "2. Display: show only confirmed matches the user requests or that clearly improve the answer. Respect text-only requests. Reading does not display. If asked only to return a clearly identified original, display it without reading it.",
  "On follow-ups, do not repeat an image already shown in this session unless the user asks to see it again or the answer needs a new visual reference. You can still inspect it without displaying it.",
  "For a specific original, check other available memory titles too. A single search hit may be ambiguous. If several images fit, ask which one without showing any. If the original is missing, say so without showing alternatives. Never claim an image is visible just because you read it.",
  "To display, end your final reply with one hidden block containing the selected IDs in order:",
  "```ov-images", '["img_<id>"]', "```",
  "Use exact IDs below. Omit the block when no display is needed. Do not print image paths or IDs in the reply. If still unsure, ask for clarification.",
];

function imageId(uri) {
  return "img_" + createHash("sha256").update(uri).digest("hex").slice(0, 12);
}

function collectCandidates(text, state, cfg, source, args, canDisplay, parts) {
  const found = new Map();
  function register(uri, owner, attachment) {
    const match = BUCKET.exec(uri) ?? (attachment && PERSONAL_IMAGE.exec(uri));
    if (!match) return;
    const [, user, ext] = match;
    if (user === "." || user === ".." || (owner && user !== owner)) return;
    if (cfg.sendIdentityHeaders && cfg.user && user !== cfg.user) return;
    const id = imageId(uri);
    const candidate = state.candidates.get(id);
    if (attachment) {
      state.cache.set(id, { id, attachment, bytes: attachment.bytes });
      if (candidate && !candidate.shown) return;
    }
    if (!candidate) state.candidates.set(id, { uri, mediaType: MEDIA_TYPES[ext], shown: false });
    found.set(id, uri);
  }
  function card(uri, body) {
    const owner = CARD.exec(uri)?.[1];
    if (!owner) return;
    for (const [, url] of body.matchAll(IMAGE)) register(url, owner);
  }

  if (source === "read") {
    const uris = [args.uri ?? args.uris].flat();
    // A session-start summary can also point directly to a bucket image.
    // Match the actual read result by its source label, never by position.
    let imageUri;
    for (const part of parts) {
      if (part.type === "text") imageUri = /^(?:Source: |=== )(viking:\/\/\S+)(?: ===)?$/.exec(part.text)?.[1];
      if (part.type === "image" && part.attachment && imageUri && uris.includes(imageUri)) {
        register(imageUri, undefined, part.attachment);
        imageUri = undefined;
      }
    }
    if (uris.length === 1) card(uris[0], text);
    else for (const block of text.split(/(?=^=== viking:\/\/)/m)) {
      const uri = /^=== (viking:\/\/[^\n]+) ===/.exec(block)?.[1];
      if (uris.includes(uri)) card(uri, block);
    }
  } else if (!source || args.mode === "context") {
    for (const [block, uri] of text.matchAll(/<memory uri="([^"]+)"[^>]*(?<!\/)>\n[\s\S]*?\n<\/memory>/g)) {
      card(uri, block);
    }
  } else {
    for (const block of text.split(/(?=^- \[(?:memory|resource|skill) )/m)) {
      const uri = /^- \[memory [^\]\n]+\] (viking:\/\/\S+)/.exec(block)?.[1];
      if (uri) card(uri, block);
    }
  }
  if (!found.size) return "";
  const [intro, inspect, ...display] = GUIDE;
  const rules = [intro];
  if (cfg.mcpEnabled !== false) rules.push(inspect);
  if (canDisplay) {
    rules.push(...display);
    for (const [id, uri] of found) {
      const label = state.candidates.get(id).shown ? "Already shown in this session: " : "";
      rules.push(label + id + " = " + uri);
    }
  }
  return rules.join("\n");
}

async function downloadImage(cfg, uri, maxBytes, signal) {
  const headers = buildOvHeaders(cfg, {
    actorPeerId: cfg.peerId,
    extraHeaders: cfg.extraHeaders ?? parseExtraHeaders(process.env.OPENVIKING_EXTRA_HEADERS),
  });
  const url = `${cfg.baseUrl}/api/v1/content/download?uri=${encodeURIComponent(uri)}`;
  const response = await fetch(url, { headers, signal, redirect: "error" });
  if (!response.ok || Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    return;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) return;
    chunks.push(chunk);
  }
  return size ? Buffer.concat(chunks, size) : undefined;
}

async function loadImages(attachments, cfg, selected, cache, signal) {
  const limits = attachments.imageLimits;
  const pending = selected.filter(item => limits.mediaTypes.includes(item.mediaType));
  const images = [];
  let remaining = limits.maxMessageImageBytes;
  while (pending.length && remaining > 0 && images.length < limits.maxImagesPerMessage && !signal.aborted) {
    // Keep completed downloads in the requested order even if one stalls.
    const batch = pending.splice(0, Math.min(4, limits.maxImagesPerMessage - images.length));
    const ready = [];
    const jobs = batch.map(async ({ id, uri, mediaType }, index) => {
      let image = cache.get(id);
      if (!image) {
        if (!BUCKET.test(uri)) return;
        const data = await downloadImage(cfg, uri, Math.min(limits.maxImageBytes, remaining), signal);
        if (!data || signal.aborted) return;
        const [attachment] = await attachments.saveImages([{ data, mediaType }]);
        if (!attachment || signal.aborted) return;
        image = { id, attachment, bytes: data.length };
        cache.set(id, image);
      }
      ready[index] = image;
    });
    await untilAborted(Promise.allSettled(jobs), signal);
    for (const image of ready) {
      if (!image || image.bytes > remaining) continue;
      images.push(image);
      remaining -= image.bytes;
    }
  }
  return images;
}

const RECORD = "plugin:openviking/images";

// Only the client consumes this projection. A display request never creates a
// user message, a model-visible attachment, or an extra model turn.
async function registerGallery(ctx) {
  const projections = ctx.get?.("sessionProjections");
  if (!projections) return;
  const schema = {
    parse(value) {
      if (!value || typeof value !== "object" || !Object.values(value).every(Array.isArray)) {
        throw new Error("Invalid OpenViking image gallery");
      }
      return value;
    },
  };
  const registration = projections.register({
    key: "openvikingImages", stateVersion: 1, stateSchema: schema,
    init: () => ({}),
    apply: (state, event) => event.type === RECORD ? { ...state, [event.data.turn]: event.data.images } : state,
    wire: { summary: false, viewSchema: schema, view: state => state },
  });
  // Older DSH hosts have no plugin records. Keep text recall and MCP read usable.
  const [, store] = await Promise.all([registration, import("@deepseek-ai/dsh-session-store")]);
  return store.appendPluginRecord;
}

export function createImageRecall(ctx, configFor, enabled, gallery = registerGallery(ctx)) {
  const sessions = new WeakMap();
  let publish = typeof gallery === "function" ? gallery : undefined;
  if (!publish) Promise.resolve(gallery).then(fn => { publish = fn; }).catch(() => {
    ctx.logger?.debug?.("[openviking:dsh] gallery unavailable on this host");
  });
  const config = session => configFor(session.header?.cwd || process.cwd());

  function candidatesFor(session, text, source, args = {}, parts = []) {
    const hasImage = source === "read" && parts.some(part => part.type === "image" && part.attachment);
    if ((!hasImage && !text.includes("viking://buckets/user/")) || !enabled(session)) return "";
    const state = sessions.get(session) ?? { candidates: new Map(), cache: new Map() };
    const note = collectCandidates(text, state, config(session), source, args, !!publish, parts);
    if (note && publish) sessions.set(session, state);
    return note;
  }

  return {
    candidatesFor,
    reset: session => sessions.delete(session),
    onMessage(session, { message, turn, interrupted }) {
      const state = sessions.get(session);
      if (!state) return;
      state.request = undefined;
      if (interrupted || !Array.isArray(message?.content) || message.content.some(p => p.type === "tool-call")) return;
      const text = message.content.filter(p => p.type === "text").map(p => p.text).join("\n");
      const ids = displayIds(text);
      if (ids.length) state.request = { turn, ids };
    },
    async endTurn({ agent, turn, signal }) {
      const session = agent.session;
      const state = sessions.get(session);
      if (!state) return;
      const { request, cache } = state;
      state.request = undefined;
      state.cache = new Map();
      if (!request || request.turn !== turn || signal?.aborted || !enabled(session)) return;
      try {
        const cfg = config(session);
        const selected = request.ids.filter(id => state.candidates.has(id)).map(id => ({ id, ...state.candidates.get(id) }));
        const timeout = AbortSignal.timeout(Math.min(cfg.timeoutMs, 3000));
        const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
        const images = await loadImages(ctx.get("attachments"), cfg, selected, cache, deadline);
        if (!signal?.aborted && enabled(session) && sessions.get(session) === state) {
          await publish(session, RECORD, { turn, images: images.map(image => image.attachment) });
          for (const { id } of images) state.candidates.get(id).shown = true;
        }
      } catch {
        ctx.logger?.warn?.("[openviking:dsh] could not show recalled images");
      }
    },
    afterTool(exec, result, decision) {
      const source = /^mcp__openviking__(search|find|read)$/.exec(exec.name)?.[1];
      if (!source || !exec.agent || result.isError || decision.kind !== "accept" || "value" in decision) return decision;
      const session = exec.agent.session;
      const parts = decision.content ?? result.content;
      const text = parts.filter(block => block.type === "text").map(block => block.text).join("\n");
      const note = candidatesFor(session, text, source, exec.arguments, parts);
      if (!note) return decision;
      const context = pluginMessage(note, { form: "recall" });
      return { ...decision, additionalContexts: [...(decision.additionalContexts ?? []), context] };
    },
  };
}
