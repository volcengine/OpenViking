// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseUniqueJson } from '../unique-json.mjs';
import { validDirectRoute } from './direct.mjs';

const DEFAULT = Object.freeze({ channel: 'stream' });
const OFF = Object.freeze({ channel: 'off' });
const CHANNELS = ['stream', 'dws', 'off'];
const id = (value) => typeof value === 'string' && value.length > 0 && value === value.trim();

export async function loadPolicy(dataDir, cliBin, configDir) {
  let data;
  try {
    data = parseUniqueJson(await readFile(path.join(dataDir, 'dingtalk-policy.json'), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw new Error(error.message.startsWith('duplicate JSON key')
        ? `Invalid dingtalk-policy.json: ${error.message}` : 'Invalid dingtalk-policy.json');
    }
    data = {};
  }
  return parsePolicy(data, cliBin, configDir);
}

export function parsePolicy(value, cliBin = 'dws', configDir) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a DingTalk policy object');
  const { groups = {}, dws, defaultChannel } = value;
  if (defaultChannel != null && !['stream', 'off'].includes(defaultChannel)) {
    throw new Error('DingTalk defaultChannel must be stream or off');
  }
  if (!groups || typeof groups !== 'object' || Array.isArray(groups)) throw new Error('Expected DingTalk groups keyed by openConversationId');
  const routes = new Map();
  for (const [group, route] of Object.entries(groups)) {
    if (!route || typeof route !== 'object' || Array.isArray(route)
      || Object.keys(route).some(key => key !== 'channel') || !CHANNELS.includes(route.channel) || !id(group)) {
      throw new Error('Invalid DingTalk group route: expected { "channel": "stream" | "dws" | "off" }');
    }
    routes.set(group, route);
  }
  const dwsGroups = [...routes].filter(([, route]) => route.channel === 'dws').map(([group]) => group);
  const allGroups = dws?.allGroups === true;
  const enabled = allGroups || dwsGroups.length > 0;
  if (enabled && dws?.configDir != null && (!id(dws.configDir) || !path.isAbsolute(dws.configDir))) {
    throw new Error('DingTalk DWS configDir must be an absolute path');
  }
  const sendAs = dws?.sendAs ?? 'robot';
  const selfOpenId = sendAs === 'user' ? dws?.userOpenId : dws?.robotOpenId;
  if (enabled && (!['user', 'robot'].includes(sendAs) || !id(dws?.profile) || !id(selfOpenId) ||
      !id(dws?.tenantId) || (dws.cliBin != null && !id(dws.cliBin)))) {
    throw new Error('DingTalk DWS requires a profile, tenantId and the sender open ID for sendAs');
  }
  const directPeer = dws?.directPeerOpenId;
  const directConversation = dws?.directConversationId;
  if (dws?.directPeerIsOwner !== undefined && typeof dws.directPeerIsOwner !== 'boolean') {
    throw new Error('DingTalk directPeerIsOwner must be a boolean');
  }
  if (dws?.directPeerIsOwner === true && directPeer == null) {
    throw new Error('DingTalk directPeerIsOwner requires a bound private route');
  }
  if (directPeer != null && (!enabled || sendAs !== 'user')) {
    throw new Error('DingTalk private mode requires a DWS user profile');
  }
  if (directConversation != null && (directPeer == null || routes.has(directConversation))) {
    throw new Error('DingTalk private conversation must be bound to a peer and absent from group routes');
  }
  if (directPeer != null && directConversation == null) {
    throw new Error('DingTalk private mode requires an explicit directConversationId');
  }
  if (directPeer != null && !validDirectRoute({
    peerOpenId: directPeer, selfOpenId, tenantId: dws.tenantId, conversationId: directConversation,
  })) {
    throw new Error('DingTalk private mode requires valid route IDs and a peer distinct from the sender');
  }
  const fallback = allGroups ? { channel: 'dws' }
    : defaultChannel === 'off' ? { channel: 'off' } : DEFAULT;
  const stream = fallback.channel === 'stream' || [...routes.values()].some((route) => route.channel === 'stream');
  if (!stream && !enabled) throw new Error('DingTalk requires an enabled Stream or DWS receive channel');
  return {
    route: (group) => directConversation != null && group === directConversation ? OFF : (routes.get(group) ?? fallback),
    dwsGroups,
    stream,
    dws: enabled ? { ...dws, allGroups, sendAs, selfOpenId, cliBin: dws.cliBin ?? cliBin,
      configDir: dws.configDir ?? configDir } : null,
  };
}
