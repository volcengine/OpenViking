# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Fingerprints contain no source text or credentials."""

import hashlib
import json
from dataclasses import asdict


def dependency_digest(record):
    return hashlib.sha256(
        json.dumps(
            {key: record.get(key) for key in ("uri", "account_id", "level", "md5", "abstract")},
            sort_keys=True,
            ensure_ascii=False,
        ).encode()
    ).hexdigest()


async def generation_contract(resolver, manager, account_id):
    """Hash effective generation settings; never persist credentials or bodies."""
    from openviking.config.generation import get_output_language_override
    from openviking.service.index_repair_store import RepairBlocked
    from openviking_cli.utils.config import get_openviking_config

    resolve = getattr(resolver, "effective_vlm_config", None)
    if not callable(resolve):
        raise RepairBlocked("generation_contract_unavailable")
    vlm = await resolve(account_id)
    config = get_openviking_config()
    payload = {
        "protocol": "rfv_semantic_v1",
        "vlm": vlm.model_dump(mode="json"),
        "semantic": asdict(config.semantic),
        "preprocessing": {
            name: asdict(getattr(config, name)) for name in ("image", "audio", "video", "code")
        },
        "language": await get_output_language_override(manager, account_id),
    }
    return hashlib.sha256(
        json.dumps(payload, sort_keys=True, ensure_ascii=False).encode()
    ).hexdigest()
