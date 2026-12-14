// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The version gate is about what the daemon's ACP transport can drive, which
// differs by major: 1.x takes the workspace as `acp --cwd` and reads one
// config file named by OPENCODE_CONFIG, while 2.x refuses that flag (the
// workspace reaches the session through session/new) and reads a config
// directory named by OPENCODE_CONFIG_DIR. Both answer the same initialize and
// session/new; drivers/opencode.mjs picks the wiring from the version below.
// 2.x wiring measured on 2.5.1 (macOS arm64): initialize answers
// agentInfo OpenCode 2.5.1, session/new returns configOptions.model, and a
// merged config in OPENCODE_CONFIG_DIR carries the policy file and the Core's
// MCP server without dropping the owner's providers.
const MINIMUM_OPENCODE = Object.freeze({ major: 1, minor: 15, patch: 7 });
const MINIMUM_OPENCODE_2 = Object.freeze({ major: 2, minor: 0, patch: 15 });

export function parseOpencodeVersion(output) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(output ?? ''));
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    raw: match[0],
  };
}

export function assertSupportedOpencodeVersion(output) {
  const version = parseOpencodeVersion(output);
  if (!version) throw new Error('opencode preflight returned an unrecognised version');
  const minimumText = `${MINIMUM_OPENCODE.major}.${MINIMUM_OPENCODE.minor}.${MINIMUM_OPENCODE.patch}`;
  const minimum2Text = `${MINIMUM_OPENCODE_2.major}.${MINIMUM_OPENCODE_2.minor}.${MINIMUM_OPENCODE_2.patch}`;
  if (version.major === MINIMUM_OPENCODE_2.major) {
    const numeric = version.minor * 1_000 + version.patch;
    const floor = MINIMUM_OPENCODE_2.minor * 1_000 + MINIMUM_OPENCODE_2.patch;
    if (numeric < floor) throw new Error(`opencode ${version.raw} is too old; update to ${minimum2Text} or newer`);
    return version;
  }
  if (version.major !== MINIMUM_OPENCODE.major) {
    throw new Error(`this release supports OpenCode 1.x (${minimumText}+) and 2.x (${minimum2Text}+); found ${version.raw}`);
  }
  const numeric = version.major * 1_000_000 + version.minor * 1_000 + version.patch;
  const floor = MINIMUM_OPENCODE.major * 1_000_000
    + MINIMUM_OPENCODE.minor * 1_000 + MINIMUM_OPENCODE.patch;
  if (numeric < floor) {
    throw new Error(`opencode ${version.raw} is too old; update to ${minimumText} or newer`);
  }
  return version;
}
