// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Built-in images a daemon card can show as its header icon. A card names one
// (content.header_icon); the Lark connector uploads it once per bot app,
// caches the image_key durably, and sends the card without it when it can't.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ICONS = {
  'ov-logo': fileURLToPath(new URL('../assets/ov-logo-white.png', import.meta.url)),
};

const digests = new Map();

export function headerIconAsset(name) {
  const file = ICONS[name];
  if (!file) throw new Error(`unknown header icon: ${name}`);
  if (!digests.has(name)) digests.set(name, createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
  return { path: file, digest: digests.get(name) };
}

export function withHeaderIcon(card, imageKey) {
  return { ...card, header: { ...card.header, icon: { tag: 'custom_icon', img_key: imageKey } } };
}
