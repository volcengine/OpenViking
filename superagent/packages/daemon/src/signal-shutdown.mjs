// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// A daemon whose shutdown() finished is not necessarily a process that exits:
// shutdown() only sets process.exitCode, and any handle still open (a keep-alive
// connection, a runtime pipe) keeps the event loop alive. pm2 then waits out the
// app's kill_timeout and sends SIGKILL, which during an upgrade can land before
// the next app is started. Leave on purpose instead.

const FLUSH_TIMEOUT_MS = 250;

function flushStream(stream) {
  return new Promise((resolve) => {
    if (!stream || stream.destroyed || stream.writableLength === 0) {
      resolve();
      return;
    }
    // The callback runs once the buffered records reached the pipe, so the last
    // daemon_stopped line is not lost to process.exit().
    stream.write('', resolve);
  });
}

export function createSignalHandler({
  daemon,
  shutdownTimeoutMs,
  logger = null,
  processRef = process,
  flushTimeoutMs = FLUSH_TIMEOUT_MS,
  forceExitGraceMs = 2_000,
}) {
  let signalHandled = false;

  return async function handleSignal(signal) {
    if (signalHandled) return;
    signalHandled = true;
    // Armed for the whole shutdown and never cleared early: if shutdown() itself
    // waits on a handle that never closes, this is what ends the process inside
    // pm2's kill_timeout instead of letting pm2 SIGKILL it.
    const forceTimer = setTimeout(() => processRef.exit(1), shutdownTimeoutMs + forceExitGraceMs);
    forceTimer.unref?.();
    let exitCode = 0;
    try {
      await daemon.shutdown(signal, 0);
    } catch (error) {
      exitCode = 1;
      logger?.error('daemon_shutdown_failed', { error });
    }
    exitCode = exitCode || processRef.exitCode || 0;
    await Promise.race([
      Promise.all([flushStream(processRef.stdout), flushStream(processRef.stderr)]),
      new Promise((resolve) => setTimeout(resolve, flushTimeoutMs)),
    ]);
    clearTimeout(forceTimer);
    processRef.exit(exitCode);
  };
}
