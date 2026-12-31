// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// A fake store's journal as a fresh session's history reads it
// (store.mjs recentCognitionJournal): the epoch's rows up to `throughSeq`,
// control rows left out, newest first.
export function journalFixture(rows = []) {
  return (epoch, throughSeq, limit) => rows
    .filter((row) => (row.epoch ?? epoch) === epoch && row.seq <= throughSeq && row.kind !== 'control')
    .sort((a, b) => b.seq - a.seq)
    .slice(0, limit);
}
