// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// How much of `heard` is in `said`, counting shared runs of two or more
// characters: single ones match between any two Chinese sentences.
export function overlap(heard, said) {
  let best = 0;
  let endHeard = 0;
  let endSaid = 0;
  let row = new Uint16Array(said.length + 1);
  for (let i = 1; i <= heard.length; i += 1) {
    const next = new Uint16Array(said.length + 1);
    for (let j = 1; j <= said.length; j += 1) {
      if (heard[i - 1] !== said[j - 1]) continue;
      next[j] = row[j - 1] + 1;
      if (next[j] > best) [best, endHeard, endSaid] = [next[j], i, j];
    }
    row = next;
  }
  if (best < 2) return 0;
  return best + overlap(heard.slice(0, endHeard - best), said.slice(0, endSaid - best))
    + overlap(heard.slice(endHeard), said.slice(endSaid));
}
