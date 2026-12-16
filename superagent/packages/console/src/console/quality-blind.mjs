// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { digest, episodeInput } from './quality-episode.mjs';

// Keep related examples together when an offline experiment later splits
// this frozen batch. Neither group assignments nor sampling order go to the
// evaluated model. A single task can join two otherwise separate scopes.
export function blindBatch(episodes) {
  const parent = new Map();
  function root(id) {
    const up = parent.get(id);
    if (!up) return id;
    const value = root(up);
    parent.set(id,value);
    return value;
  }
  for (const episode of episodes) {
    for (const e of [...episode.before,...episode.after]) {
      if (!e.task) continue;
      const a = root(episode.group), b = root('task/'+e.task);
      if (a === b) continue;
      if (a < b) parent.set(b,a);
      else parent.set(a,b);
    }
  }
  const index = [], inputs = [], seen = new Set();
  for (const e of [...episodes].sort((a,b) => a.identity.localeCompare(b.identity))) {
    if (seen.has(e.identity)) throw new Error('duplicate_input');
    seen.add(e.identity);
    const input = episodeInput(e);
    if (input.message.seconds !== 0 || input.before.some(item => item.seconds >= 0)) throw new Error('invalid_cutoff');
    // No seq, source, model suggestion, flags, later events or answers.
    inputs.push({id:e.identity,input});
    index.push({id:e.identity,seq:e.anchor.seq,group:digest(root(e.group)),inputDigest:digest(input)});
  }
  return {inputs,index};
}

export async function writeBlindBatch(dir,episodes) {
  if (!episodes.length) throw new Error('no_valid_inputs');
  const {inputs,index} = blindBatch(episodes);
  const encode = rows => rows.map(row => JSON.stringify(row)).join('\n')+'\n';
  // Fail if the destination already exists. Never replace an earlier split.
  try {
    await mkdir(dir,{mode:0o700});
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('batch_already_exists');
    throw error;
  }
  try {
    await writeFile(path.join(dir,'index.jsonl'),encode(index),{mode:0o600,flag:'wx'});
    await writeFile(path.join(dir,'blind.jsonl'),encode(inputs),{mode:0o600,flag:'wx'});
  } catch (error) {
    await rm(dir,{recursive:true,force:true});
    throw error;
  }
  return {prepared:inputs.length,groups:new Set(index.map(row=>row.group)).size};
}
