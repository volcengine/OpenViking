// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The browser and the job runner accept the same Ark endpoint identifiers.
// Never put arbitrary model strings, credentials or URLs in a study path.
export const validEp = ep => typeof ep === 'string' && ep.length <= 96 &&
  /^ep-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(ep);
export const validKey = key => typeof key === 'string' && /^[\x21-\x7e]{1,512}$/.test(key);
