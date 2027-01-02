// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { t } from './i18n.mjs';
import { instancePinyin } from './instance-pinyin.mjs';
import { instanceIdProblem, superagentHome } from './manifest.mjs';

// What a new instance is called and where it lives, for `ovsa setup` and the
// console alike. A Feishu/Lark bot can be renamed on the page that makes it, so
// this is settled once that page is confirmed, and nothing is made before.

// The name a bot has on Feishu/Lark, '' for one an instance cannot go by.
export function larkDisplayName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  return name.length <= 40 && !/\p{Cc}/u.test(name) ? name : '';
}

// The id a name comes to, and the instance's own data, workspace and OpenViking
// config, none of them in use: { id, dataDir, workspace, ovConfig }. `fallback`
// is the id for a name that leaves none; `taken` has ids in use elsewhere, and
// `profiles` the lark-cli profiles of this machine.
export function placeInstance({ name, fallback, agents = [], taken = [], profiles = [], env, homeDir }) {
  const slug = instancePinyin(name.normalize('NFKC')).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const base = !slug ? fallback : /^[a-z]/.test(slug) ? slug : `bot-${slug}`;
  const used = new Set([...taken, ...agents.map((agent) => agent.displayName ?? agent.id)].map((value) => value.toLowerCase()));
  const logins = new Set([...profiles.map((profile) => profile.name), ...agents.map(({ profile }) => profile)]
    .filter(Boolean).map((value) => value.toLowerCase()));
  const reserved = new Set(agents.flatMap(({ dataDir, workspace, ovConfig }) => [dataDir, workspace, ovConfig])
    .filter(Boolean).map((file) => path.resolve(file).toLowerCase()));
  for (let index = 1; index <= 10000; index += 1) {
    const suffix = index === 1 ? '' : `-${index}`;
    const id = base.slice(0, 32 - suffix.length).replace(/-+$/, '') + suffix;
    if (instanceIdProblem(id, { agents }) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(id)
      || used.has(id) || logins.has(`superagent-${id}`)) continue;
    const home = superagentHome(env);
    const place = { dataDir: path.join(home, 'data', id), workspace: path.join(homeDir, 'superagent-workspace', id), ovConfig: path.join(home, 'ov', `${id}.json`) };
    if (Object.values(place).some((file) => reserved.has(file.toLowerCase()) || fs.lstatSync(file, { throwIfNoEntry: false }))) continue;
    return { id, ...place };
  }
  throw new Error(t('找不到可用的实例标识，换个机器人名字再试', 'No free instance ID. Try another bot name.'));
}
