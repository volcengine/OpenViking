# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Offline migration of the four local metadata stores."""


class MigrationError(ValueError):
    """A diagnostic safe to display without the original config, row or SQL."""
