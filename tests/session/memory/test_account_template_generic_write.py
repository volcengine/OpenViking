# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import pytest
import yaml

from openviking.session.memory.account_templates import (
    EDITABLE_MEMORY_TEMPLATE_FIELDS,
    memory_template_data,
    memory_template_result,
    normalize_account_memory_template_write,
    resolve_account_memory_registry,
    validate_account_memory_template_transfer,
)
from openviking.session.memory.memory_type_registry import MemoryTypeRegistry
from openviking_cli.exceptions import InvalidArgumentError


@pytest.fixture(scope="module")
def registry() -> MemoryTypeRegistry:
    return MemoryTypeRegistry()


async def test_account_override_keeps_directory_maintenance(registry, monkeypatch):
    schema = registry.get("entities")
    stored = memory_template_data(schema)
    assert "directory_maintenance" not in stored
    stored["description"] = "An existing account override."

    async def read_template(_fs, _account, name):
        return stored if name == "entities" else None

    monkeypatch.setattr(
        "openviking.session.memory.account_templates.read_account_memory_template", read_template
    )
    resolved = await resolve_account_memory_registry(None, "account", registry)

    assert resolved.get("entities").description == stored["description"]
    assert resolved.get("entities").directory_maintenance == schema.directory_maintenance


async def test_old_preferences_override_inherits_flat_deployment_schema(registry, monkeypatch):
    schema = registry.get("preferences")
    stored = memory_template_data(schema)
    stored["_updated_at"] = "2026-09-01T00:00:00+00:00"
    stored["filename_template"] = "{{ user|lower }}/{{ topic|lower }}.md"
    stored["embedding_template"] = "{{ user }} {{ topic }} {{ content }}"
    stored["overview_template"] = "Preferences by user"
    stored["description"] = "Account preferences."
    for field in stored["fields"]:
        field["description"] = f"Account {field['name']}."
    stored["fields"].insert(0, {"name": "user", "type": "string", "merge_op": "immutable"})

    async def read_template(_fs, _account, name):
        return stored if name == "preferences" else None

    monkeypatch.setattr(
        "openviking.session.memory.account_templates.read_account_memory_template", read_template
    )
    resolved = await resolve_account_memory_registry(None, "account", registry)
    result = memory_template_result(registry, stored, "preferences")
    effective = result["effective"]
    assert memory_template_data(resolved.get("preferences")) == effective
    assert result["updated_at"] == stored["_updated_at"]
    assert effective["filename_template"] == "{{ topic|lower }}.md"
    assert effective["embedding_template"] == schema.embedding_template
    assert effective["overview_template"] == schema.overview_template
    assert effective["description"] == stored["description"]
    assert effective["fields"] == stored["fields"][1:]
    assert stored["fields"][0]["name"] == "user"
    normalize_account_memory_template_write(
        "viking://system/memory/memory_templates/custom/preferences.yaml",
        yaml.safe_dump(effective),
        "replace",
        registry=registry,
    )


def test_custom_preferences_layout_is_not_rebased(registry):
    stored = memory_template_data(registry.get("preferences"))
    stored["filename_template"] = "{{ user }}/{{ topic }}.md"
    stored["fields"].insert(0, {"name": "user", "type": "string"})
    assert memory_template_result(registry, stored, "preferences")["effective"] == stored


@pytest.mark.parametrize("memory_type", EDITABLE_MEMORY_TEMPLATE_FIELDS)
def test_generic_write_accepts_complete_template_with_editable_changes(registry, memory_type):
    data = memory_template_data(registry.get(memory_type))
    data["description"] += "\nAccount instructions."

    normalize_account_memory_template_write(
        f"viking://system/memory/memory_templates/custom/{memory_type}.yaml",
        yaml.safe_dump(data),
        "replace",
        registry=registry,
    )


@pytest.mark.parametrize("memory_type", EDITABLE_MEMORY_TEMPLATE_FIELDS)
def test_generic_write_rejects_locked_field_change(registry, memory_type):
    data = memory_template_data(registry.get(memory_type))
    data["filename_template"] = "unmanaged-{{ memory_type }}.md"

    with pytest.raises(InvalidArgumentError, match="filename_template is locked"):
        normalize_account_memory_template_write(
            f"viking://system/memory/memory_templates/custom/{memory_type}.yaml",
            yaml.safe_dump(data),
            "replace",
            registry=registry,
        )


def test_generic_write_requires_complete_template(registry):
    with pytest.raises(InvalidArgumentError, match="complete deployment template"):
        normalize_account_memory_template_write(
            "viking://system/memory/memory_templates/custom/profile.yaml",
            yaml.safe_dump({"memory_type": "profile", "description": "Account profile"}),
            "replace",
            registry=registry,
        )


def test_generic_write_rejects_append_for_managed_template(registry):
    data = memory_template_data(registry.get("profile"))

    with pytest.raises(InvalidArgumentError, match="append is not supported"):
        normalize_account_memory_template_write(
            "viking://system/memory/memory_templates/custom/profile.yaml",
            yaml.safe_dump(data),
            "append",
            registry=registry,
        )


def test_generic_write_rejects_registered_noneditable_template(registry):
    private_registry = MemoryTypeRegistry(load_schemas=False)
    private_registry.register(
        registry.get("profile").model_copy(update={"memory_type": "private"}, deep=True)
    )

    with pytest.raises(InvalidArgumentError, match="not editable"):
        normalize_account_memory_template_write(
            "viking://system/memory/memory_templates/custom/private.yaml",
            "arbitrary",
            "replace",
            registry=private_registry,
        )


@pytest.mark.parametrize(
    "uri",
    [
        "viking://system/memory/memory_templates/custom/customer-defined.yaml",
        "viking://system/memory/memory_templates/custom/team/profile.yaml",
    ],
)
def test_generic_write_keeps_unmanaged_custom_files_unrestricted(registry, uri):
    assert (
        normalize_account_memory_template_write(uri, "arbitrary", "append", registry=registry)
        == "arbitrary"
    )


def test_generic_write_roundtrip_replaces_server_timestamp(registry):
    data = memory_template_data(registry.get("profile"))
    data["description"] += "\nAccount instructions."
    data["_updated_at"] = "forged"

    normalized = normalize_account_memory_template_write(
        "viking://system/memory/memory_templates/custom/profile.yaml",
        yaml.safe_dump(data),
        "replace",
        registry=registry,
    )

    stored = yaml.safe_load(normalized)
    assert stored.pop("_updated_at") != "forged"
    assert stored == {key: value for key, value in data.items() if key != "_updated_at"}


def test_transfer_rejects_registered_template_target_only(registry):
    with pytest.raises(InvalidArgumentError, match="must be updated through write"):
        validate_account_memory_template_transfer(
            "viking://system/memory/memory_templates/custom/profile.yaml",
            registry=registry,
        )

    validate_account_memory_template_transfer(
        "viking://system/memory/memory_templates/custom/customer-defined.yaml",
        registry=registry,
    )
