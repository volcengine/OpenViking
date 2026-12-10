#!/bin/sh
# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
# Fetches LarkAgentX into STATE_DIR. It has no license, so it is never copied
# into this repository; git checks the content against the pinned commit.
set -eu
umask 077
commit=97ad48e69e34bd8c78ee30f795b7c3759dd81659
mkdir -p "${1:?usage: setup.sh STATE_DIR}"
state=$(cd "$1" && pwd)
src=$state/LarkAgentX
git init -q "$src"
git -C "$src" fetch -q --depth 1 https://github.com/cv-cat/LarkAgentX "$commit"
git -C "$src" checkout -q --force "$commit"
python3 -m pip install -q --disable-pip-version-check --upgrade --target "$state/deps" -r "$src/requirements.txt"
echo "Installed. Sign in with: python3 $(cd "$(dirname "$0")" && pwd)/connector.py $state login"
