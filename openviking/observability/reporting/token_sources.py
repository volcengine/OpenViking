# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Compatibility names for the original Dashboard collector."""

from openviking.core.model_context import bind_model_source as bind_dashboard_token_source_type
from openviking.observability.model_source import (
    get_model_source as get_dashboard_token_source_type,
)

__all__ = ["bind_dashboard_token_source_type", "get_dashboard_token_source_type"]
