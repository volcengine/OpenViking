// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Closing an HTTP server only stops it accepting connections: an idle keep-alive
// client keeps the socket (and therefore the process) alive. Close idle sockets
// at once and destroy whatever is still busy when the grace period ends, so a
// shutdown cannot wait forever on a client that will not hang up.
export function closeServer(server, timeoutMs = 2_000) {
  return new Promise((resolve) => {
    if (!server?.listening) {
      resolve();
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(() => {
      server.closeAllConnections?.();
      finish();
    }, timeoutMs);
    timer.unref?.();
    server.close(() => {
      clearTimeout(timer);
      finish();
    });
    server.closeIdleConnections?.();
  });
}
