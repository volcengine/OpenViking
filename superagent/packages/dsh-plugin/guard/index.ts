// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Ends a host whose plugin did not load when whoever started it is gone.
//
// DSH exits at the end of stdin by itself, but it leaves the reading to the
// protocol, which is the host plugin (../src/pipe.ts). Without that plugin
// nobody reads, the end never shows, and a host whose daemon was killed before
// it could end it would stay for good.
//
// This directory is a package of its own because DSH refuses a plugin by its
// package: `engines.dsh` of the host plugin must not take this one with it.

export const name = 'ovsa-stdin-guard';

export function apply(ctx: any): void {
  // Not before the plugins have settled: what is read here is lost to a host
  // plugin that is still to come.
  ctx.get('appReady').onReady(() => {
    if (process.stdin.listenerCount('data') === 0) process.stdin.resume();
  });
}
