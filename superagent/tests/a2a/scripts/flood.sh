#!/usr/bin/env bash
# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

# Case C11, message flood: sends COUNT numbered messages and an END marker to a
# test group. A person runs this with their own lark-cli login; the judge must
# not, since an agent's messages only go out through its delivery tools.
#   bash scripts/flood.sh <chat_id> [count=100]
set -euo pipefail

chat="${1:?usage: bash scripts/flood.sh <chat_id> [count=100]}"
count="${2:-100}"
lark="${LARK_CLI:-lark-cli}"

sum=0
for n in $(seq 1 "$count"); do
  value=$(( (n * 7) % 10 ))
  sum=$(( sum + value ))
  "$lark" im +messages-send --as user --chat-id "$chat" --text "[C11] #$n 值 $value" >/dev/null
  echo "sent $n/$count"
done
"$lark" im +messages-send --as user --chat-id "$chat" --text "[C11] END" >/dev/null
echo "expected answer: $count 条，和 $sum"
