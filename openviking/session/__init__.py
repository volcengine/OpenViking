# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Session management module."""

from typing import TYPE_CHECKING, Optional

from openviking.session.session import Session, SessionMeta, SessionStats
from openviking.storage.vikingdb_manager import VikingDBManager
from openviking_cli.utils import get_logger

logger = get_logger(__name__)

if TYPE_CHECKING:
    from openviking.config.vlm import VLMResolver
    from openviking.session.compressor_v3 import SessionCompressorV3


def create_session_compressor(
    vikingdb: VikingDBManager,
    skill_processor=None,
    vlm_resolver: Optional["VLMResolver"] = None,
    runtime_config_manager=None,
) -> "SessionCompressorV3":
    """Create the v3 session compressor."""
    logger.debug("using v3 memory compressor (v2 + commit streaming train)")
    from openviking.session.compressor_v3 import SessionCompressorV3

    return SessionCompressorV3(
        vikingdb=vikingdb,
        skill_processor=skill_processor,
        vlm_resolver=vlm_resolver,
        runtime_config_manager=runtime_config_manager,
    )


__all__ = [
    # Session
    "Session",
    "SessionMeta",
    "SessionStats",
    # Compressor
    "create_session_compressor",
]
