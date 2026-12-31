# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""ovcli.conf stays loadable by every reader that claims to read it."""

import json
import runpy
import sys
from dataclasses import dataclass
from inspect import getdoc
from pathlib import Path

import pytest
from pydantic import TypeAdapter

from openviking_cli.utils.config.open_viking_config import OpenVikingConfig
from openviking_cli.utils.config.ovcli_config import OVCLIConfig, load_ovcli_config as load_cli_config
from openviking_cli.utils.config.parser_config import AnydocConfig, AudioConfig
from openviking_gateway.config import StandaloneGatewayConfig

REPO_ROOT = Path(__file__).resolve().parents[1]
EXAMPLE = REPO_ROOT / "examples" / "ovcli.conf.example"
SCHEMAS_DIR = REPO_ROOT / "docs" / "images" / "schemas"

sys.path.insert(0, str(REPO_ROOT / "sdk" / "python"))
from openviking_sdk.config import load_ovcli_config as load_sdk_config  # noqa: E402

LOADERS = pytest.mark.parametrize("load", [load_cli_config, load_sdk_config], ids=["cli", "sdk"])


def _property_key_map(schema: dict) -> dict[str, set[str]]:
    keys = {"<root>": set(schema.get("properties", {}).keys())}
    for name, definition in schema.get("$defs", {}).items():
        if isinstance(definition, dict) and "properties" in definition:
            keys[name] = set(definition["properties"].keys())
    return keys


@LOADERS
def test_shipped_example_loads(load):
    assert load(str(EXAMPLE)) is not None
    if load is load_cli_config:
        for filename, model in (
            ("ov.conf.schema.json", OpenVikingConfig),
            ("ovcli.conf.schema.json", OVCLIConfig),
            ("gateway.conf.schema.json", StandaloneGatewayConfig),
        ):
            committed = json.loads((SCHEMAS_DIR / filename).read_text(encoding="utf-8"))
            assert _property_key_map(committed) == _property_key_map(model.model_json_schema()), (
                f"{filename} drifted from {model.__name__}; "
                "run: python3 docs/scripts/export-config-schemas.py"
            )


def test_export_preserves_dataclass_descriptions():
    exporter = runpy.run_path(str(REPO_ROOT / "docs" / "scripts" / "export-config-schemas.py"))
    exported = exporter["build_schemas"]()["ov.conf.schema.json"]["$defs"]
    shipped = json.loads((SCHEMAS_DIR / "ov.conf.schema.json").read_text(encoding="utf-8"))
    for cls in (AnydocConfig, AudioConfig):
        description = exported[cls.__name__]["description"]
        assert description == getdoc(cls)
        assert shipped["$defs"][cls.__name__]["description"] == description

    @dataclass
    class Undocumented:
        enabled: bool = True

    schema = TypeAdapter(Undocumented).json_schema(
        schema_generator=exporter["ConfigSchemaGenerator"]
    )
    assert "description" not in schema


@LOADERS
def test_plugin_section_is_accepted(load, tmp_path):
    path = tmp_path / "ovcli.conf"
    data = {"url": "http://localhost:1933", "agent_id": "测试", "plugin": {"recallCompress": "off"}}
    path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

    assert load(str(path)).agent_id == "测试"


@LOADERS
def test_unknown_field_is_still_rejected(load, tmp_path):
    path = tmp_path / "ovcli.conf"
    path.write_text(json.dumps({"url": "http://localhost:1933", "nonsense": 1}))

    with pytest.raises(ValueError):
        load(str(path))
