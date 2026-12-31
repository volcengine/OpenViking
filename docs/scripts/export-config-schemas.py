#!/usr/bin/env python3
"""Export canonical JSON Schemas for OpenViking configuration files from Pydantic models.

Usage:
    python3 docs/scripts/export-config-schemas.py           # write schemas to docs/images/schemas/
    python3 docs/scripts/export-config-schemas.py --check   # fail if committed schemas drifted
"""

from __future__ import annotations

import argparse
import json
import sys
from inspect import cleandoc
from pathlib import Path

from pydantic.json_schema import GenerateJsonSchema, JsonSchemaValue
from pydantic_core import core_schema

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

OUT_DIR = REPO_ROOT / "docs" / "images" / "schemas"
SCHEMA_DRAFT = "https://json-schema.org/draft/2020-12/schema"
SCHEMA_BASE_URL = "https://docs.openviking.ai/schemas"


class ConfigSchemaGenerator(GenerateJsonSchema):
    def dataclass_schema(self, schema: core_schema.DataclassSchema) -> JsonSchemaValue:
        result = super().dataclass_schema(schema)
        cls = schema["cls"]
        doc = cls.__doc__
        # Older Pydantic skips stdlib dataclass docs; don't export generated signatures as prose.
        if doc and not doc.startswith(f"{cls.__name__}("):
            result.setdefault("description", cleandoc(doc))
        return result


def build_schemas() -> dict[str, dict]:
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfig
    from openviking_cli.utils.config.ovcli_config import OVCLIConfig
    from openviking_gateway.config import StandaloneGatewayConfig

    specs = [
        ("ov.conf.schema.json", OpenVikingConfig),
        ("ovcli.conf.schema.json", OVCLIConfig),
        ("gateway.conf.schema.json", StandaloneGatewayConfig),
    ]
    result: dict[str, dict] = {}
    for filename, model in specs:
        schema = model.model_json_schema(schema_generator=ConfigSchemaGenerator)
        result[filename] = {
            "$schema": SCHEMA_DRAFT,
            "$id": f"{SCHEMA_BASE_URL}/{filename}",
            **schema,
        }
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Verify committed schemas match Pydantic models.")
    args = parser.parse_args()

    schemas = build_schemas()
    drifted: list[str] = []

    for filename, schema in schemas.items():
        target = OUT_DIR / filename
        rendered = json.dumps(schema, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
        if args.check:
            if not target.is_file() or json.loads(target.read_text(encoding="utf-8")) != schema:
                drifted.append(str(target.relative_to(REPO_ROOT)))
        else:
            OUT_DIR.mkdir(parents=True, exist_ok=True)
            target.write_text(rendered, encoding="utf-8")
            print(f"Wrote {target.relative_to(REPO_ROOT)} ({len(rendered.splitlines())} lines)")

    if args.check:
        if drifted:
            print("Config JSON schemas are out of date:", ", ".join(drifted), file=sys.stderr)
            print("Regenerate with: python3 docs/scripts/export-config-schemas.py", file=sys.stderr)
            return 1
        print(f"All {len(schemas)} config JSON schemas match current Pydantic models.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
