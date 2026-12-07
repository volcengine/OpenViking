#!/usr/bin/env bash
# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

# Case C11, message flood: sends COUNT numbered messages and an END marker to a
# test group. A person runs this with their own lark-cli login; the judge must
# not, since an agent's messages only go out through its delivery tools.
#   bash scripts/flood.sh <chat_id> [count=100] [lang=zh|en]
# lang is the language of the lines, the one the round's stimuli are in.
set -euo pipefail

chat="${1:?usage: bash scripts/flood.sh <chat_id> [count=100] [lang=zh|en]}"
count="${2:-100}"
lang="${3:-zh}"
case "$lang" in
  zh) word="值"; answer() { echo "$1 条，和 $2"; } ;;
  en) word="value"; answer() { echo "$1 lines, sum $2"; } ;;
  *) echo "lang is zh or en" >&2; exit 2 ;;
esac
lark="${LARK_CLI:-lark-cli}"

sum=0
for n in $(seq 1 "$count"); do
  value=$(( (n * 7) % 10 ))
  sum=$(( sum + value ))
  "$lark" im +messages-send --as user --chat-id "$chat" --text "[C11] #$n $word $value" >/dev/null
  echo "sent $n/$count"
done
"$lark" im +messages-send --as user --chat-id "$chat" --text "[C11] END" >/dev/null
echo "expected answer: $(answer "$count" "$sum")"
