// GENERATED FROM examples/agent-hook-plugin/lib. DO NOT EDIT.
/** Request-local estimates, never provider billing counts. Unknown is not zero. */
export function tokenCount(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value) : undefined;
}

export function estimateContextTokens(value) {
  if (value == null) return 0;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  let tokens = 0;
  for (const char of text ?? "") {
    const cp = char.codePointAt(0);
    tokens += cp > 0xffff ? 2 : cp >= 0x1100 && cp <= 0xffef ? 1.5 : 0.25;
  }
  return Math.ceil(tokens);
}

/** inputLimit is already an input cap; reserve output only from the full window. */
export function remainingContextTokens({ contextWindow, inputLimit, usedTokens, outputTokens } = {}) {
  const window = tokenCount(contextWindow);
  const input = tokenCount(inputLimit);
  const used = tokenCount(usedTokens);
  if (used === undefined || (window === undefined && input === undefined)) return undefined;
  const output = tokenCount(outputTokens) ?? Math.ceil((window ?? input) * 0.1);
  const ceiling = Math.min(input ?? Infinity, window !== undefined ? Math.max(0, window - output) : Infinity);
  return Math.max(0, Math.floor(ceiling - used));
}

/** Keep complete blocks and their wrappers; never emit a sliced instruction. */
export function fitContextBlocks(blocks, availableTokens) {
  let remaining = tokenCount(availableTokens);
  return blocks.map((block) => {
    if (typeof block !== "string" || !block) return "";
    if (remaining === undefined) return block;
    const cost = estimateContextTokens(block + "\n\n");
    if (cost > remaining) return "";
    remaining -= cost;
    return block;
  });
}

/** Pi's provider view contains tagged OV text, including replayed ledger blocks. */
export function limitTaggedContext(messages, limits) {
  const copies = structuredClone(messages);
  const slots = [];
  const strip = (text, set) => {
    const blocks = [];
    const base = text.replace(/<openviking-context\b[^>]*>[\s\S]*?<\/openviking-context>\s*/g, (block) => {
      blocks.push(block.trimEnd());
      return "";
    });
    if (blocks.length) {
      set(base);
      slots.push({ base, blocks, set });
    }
  };
  for (const message of copies) {
    if (typeof message.content === "string") strip(message.content, text => { message.content = text; });
    else if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part.type === "text" && typeof part.text === "string") strip(part.text, text => { part.text = text; });
      }
    }
  }
  let remaining = remainingContextTokens({ ...limits, usedTokens: estimateContextTokens(copies) });
  if (remaining === undefined) return messages;
  for (const slot of slots) {
    const kept = [];
    const baseCost = estimateContextTokens(JSON.stringify(slot.base));
    let cost = 0;
    for (const block of slot.blocks) {
      const candidate = [...kept, block].join("\n\n") + "\n\n" + slot.base;
      const delta = estimateContextTokens(JSON.stringify(candidate)) - baseCost + 1;
      if (delta <= remaining) {
        kept.push(block);
        cost = delta;
      }
    }
    if (kept.length) {
      remaining -= cost;
      slot.set(kept.join("\n\n") + "\n\n" + slot.base);
    }
  }
  return copies;
}
