// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The daemon links the plugins' shared modules, which live outside superagent/
// (`@openviking/agent-hook-lib`, a file: dependency), so there is no second
// copy in the repository. A release takes them from the same commit.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const LIB = 'examples/agent-hook-plugin/lib';
const PACKAGE = ['node_modules', '@openviking', 'agent-hook-lib'];

// Before `npm ci` in `app`, a staged superagent/: puts the modules where the
// dependency points, beside it.
export function stageSharedLib({ repo, ref, app }) {
  const target = path.join(path.dirname(app), ...LIB.split('/'));
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  const archive = `${target}.tar`;
  execFileSync('git', ['archive', '--format=tar', `--output=${archive}`, `${ref}:${LIB}`], { cwd: path.dirname(path.resolve(repo)) });
  execFileSync('tar', ['-xf', archive, '-C', target]);
  fs.rmSync(archive);
}

// After it: the files themselves in place of npm's link.
export function materializeSharedLib(app) {
  const link = path.join(app, ...PACKAGE);
  if (!fs.lstatSync(link).isSymbolicLink()) throw new Error(`Expected a link: ${link}`);
  const source = fs.realpathSync(link);
  fs.unlinkSync(link);
  fs.cpSync(source, link, { recursive: true });
}
