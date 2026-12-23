// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { pathToFileURL } from 'node:url';
import os from 'node:os';
import { readManifest } from './manifest.mjs';
import { detectOpenViking } from './ov.mjs';
import { languageChoice, setLanguage, t } from './i18n.mjs';

// The installers' check before they activate a release, asking nothing:
// every instance reaches OV with its own config, or without instances the
// default connection works (unless setup runs next and asks for one). A
// release installs without OpenViking, so the installers only report what
// fails here, one line per instance, with how to change its connection.
export async function checkInstallationOV({ env = process.env, detect = detectOpenViking } = {}) {
  const { value } = readManifest(env);
  const instances = value?.agents ?? [{ id: '', ovConfig: undefined }];
  const problems = [];
  for (const agent of instances) {
    const result = await detect({ env, homeDir: env.HOME || os.homedir(), configPath: agent.ovConfig });
    if (result?.usable) continue;
    const reason = result?.reason ?? t('未检测到服务', 'no service found');
    problems.push(agent.id
      ? t(`实例 ${agent.id} 的 OpenViking 不可用：${reason}。要换连接：运行 ovsa setup，选这个实例，再选 OpenViking。`,
        `Instance ${agent.id} cannot reach OpenViking: ${reason}. To change its connection, run ovsa setup, pick this instance, then OpenViking.`)
      : t(`还没有可用的 OpenViking：${reason}。运行 ovsa setup 时选择或填写一个连接。`,
        `No OpenViking is available yet: ${reason}. ovsa setup asks for a connection.`));
  }
  if (problems.length) throw new Error(problems.join('\n'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  setLanguage(languageChoice().language);
  try {
    await checkInstallationOV();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
