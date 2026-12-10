# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Shared automatic-repair eligibility, checked at capture and execution."""

from openviking.core.namespace import classify_uri, uri_parts
from openviking.core.namespace_policy import namespace_policy_for_uri
from openviking.service.index_repair_store import RepairBlocked
from openviking.storage.internal_names import is_storage_internal_name


def require_repair_scope(uri):
    classification = classify_uri(uri)
    parts = uri_parts(uri)
    if not namespace_policy_for_uri(uri).supports_reindex:
        raise RepairBlocked("namespace_file_only")
    if classification.content_index is None and parts[0] != "resources":
        raise RepairBlocked("namespace_not_indexed")
    if any(is_storage_internal_name(part) for part in parts) or parts[-1].startswith("."):
        raise RepairBlocked("internal_source")
    return classification
