import { untilAborted } from "./host.mjs";
import { parseExtraHeaders } from "./shared/mcp-proxy-config.mjs";
import { buildOvHeaders } from "./shared/ov-http.mjs";

const MEDIA_TYPES = { jpg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp" };

// Keep the order of first appearance across cards in the final recall block.
function imageLinks(context, cfg) {
  const recall = context.match(/<openviking-context>([\s\S]*?)<\/openviking-context>/)?.[1];
  if (!recall) return [];
  const links = new Map();
  const cards = /<memory uri="viking:\/\/user\/([\w.@-]+)\/(?:peers\/[\w.@-]+\/)?memories\/[^"]+"[^>]*(?<!\/)>\n([\s\S]*?)\n<\/memory>/g;
  const images = /\]\((viking:\/\/buckets\/user\/([\w.@-]+)\/memory\/\d{4}\/\d{2}\/\d{2}\/[0-9a-f]{16}\.(jpg|png|gif|webp))\)/g;
  for (const [, owner, body] of recall.matchAll(cards)) {
    if (owner === "." || owner === ".." || (cfg.sendIdentityHeaders && cfg.user && owner !== cfg.user)) continue;
    for (const [, uri, user, ext] of body.matchAll(images)) {
      if (user === owner) links.set(uri, MEDIA_TYPES[ext]);
    }
  }
  return [...links];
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

export async function collectRecallImages(ctx, agent, cfg, context, signal) {
  const links = imageLinks(context, cfg);
  if (!links.length) return;
  try {
    const attachments = ctx.get("attachments");
    const llm = ctx.get("llm");
    const route = agent.session.requestHeader?.()?.config;
    const provider = route?.provider ?? agent.options?.provider;
    const model = route?.model ?? agent.options?.model;
    if (!attachments || !llm || !provider || !model) return;
    const limits = attachments.imageLimits;
    const info = await untilAborted(llm.resolveModelInfo(provider, model, signal), signal);
    if (!info?.inputModalities?.includes("image") || signal.aborted) return;
    const pending = links.filter(([, type]) => limits.mediaTypes.includes(type));
    const images = [];
    let remaining = limits.maxMessageImageBytes;
    while (pending.length && remaining > 0 && images.length < limits.maxImagesPerMessage && !signal.aborted) {
      // Limit concurrent downloads. A slow or invalid image must not block the others at the deadline.
      const batch = pending.splice(0, Math.min(4, limits.maxImagesPerMessage - images.length));
      const ready = [];
      const jobs = batch.map(async ([uri, mediaType], index) => {
        const data = await downloadImage(cfg, uri, Math.min(limits.maxImageBytes, remaining), signal);
        if (!data || signal.aborted) return;
        const [attachment] = await attachments.saveImages([{ data, mediaType }]);
        if (attachment && !signal.aborted) ready[index] = { uri, attachment, bytes: data.length };
      });
      await untilAborted(Promise.allSettled(jobs), signal);
      // Apply the total size limit in recall order, regardless of which download finished first.
      for (const image of ready) {
        if (!image || image.bytes > remaining) continue;
        images.push(image);
        remaining -= image.bytes;
      }
    }
    return images;
  } catch (error) {
    if (!signal.aborted) ctx.logger?.debug?.(`[openviking:dsh] image recall skipped (${error.name})`);
  }
}
