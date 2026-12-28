// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// A card can carry its text in up to 16 languages, and the client shows the
// one its own language asks for. The message JSON keeps them all, so one
// locale is read, once: English first, then Chinese, then whatever the card
// lists first. Reading every copy would put the same sentence in the prompt
// two or three times, in languages the reader never chose.
const LOCALES = new Set([
  'zh_cn', 'zh_hk', 'zh_tw', 'en_us', 'ja_jp', 'id_id', 'vi_vn', 'th_th',
  'pt_br', 'es_es', 'ko_kr', 'de_de', 'fr_fr', 'it_it', 'ru_ru', 'ms_my',
]);
const LOCALE_PRIORITY = ['en', 'zh'];

export const isLarkLocale = (key) => LOCALES.has(key.toLowerCase());

function localeRank(locale) {
  const rank = LOCALE_PRIORITY.indexOf(String(locale).toLowerCase().split('_')[0]);
  return rank === -1 ? LOCALE_PRIORITY.length : rank;
}

export function localeValues(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return [];
  return Object.entries(map)
    .filter(([locale]) => isLarkLocale(locale))
    .sort(([left], [right]) => localeRank(left) - localeRank(right))
    .map(([, value]) => value);
}
