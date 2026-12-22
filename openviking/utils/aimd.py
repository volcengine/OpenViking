# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Integer AIMD state; callers own synchronization and recovery policy."""


class AimdState:
    def __init__(self, ceiling: int):
        self.ceiling = self.limit = max(1, ceiling)
        self._epoch = 0

    @property
    def epoch(self) -> int:
        return self._epoch

    def configure(self, ceiling: int) -> bool:
        old_limit = self.limit
        self.ceiling = max(1, ceiling)
        self.limit = min(self.limit, self.ceiling)
        return self.limit != old_limit

    def limited(self, epoch: int) -> bool:
        if epoch != self._epoch:
            return False
        self.limit = max(1, self.limit // 2)
        self._epoch += 1
        return True

    def increase(self, epoch: int) -> bool:
        if epoch != self._epoch or self.limit >= self.ceiling:
            return False
        self.limit += 1
        return True
