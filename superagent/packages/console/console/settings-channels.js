// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Status lists individual mailboxes. Runtime only knows the configured channel
// types, so keep those rows without status badges if the status request fails.
export function settingsChannels(runtime, status) {
  const channels = status?.connectors ?? runtime.connectors.map((id) => ({ id }));
  return {
    primary: channels.find(({ id }) => id === runtime.channel),
    others: channels.filter(({ id }) => id !== runtime.channel),
  };
}
