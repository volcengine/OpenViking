# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Structured JSON documents for MATLAB formats that carry nested structure.

The formats here are represented as JSON objects instead of Markdown tables so
that nesting, ordering and references stay machine-readable: SLDD dictionary
trees, Live Script notebooks, figure object trees, test containers,
requirement sets and App Designer apps.
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import re
import struct
import zipfile
from pathlib import Path
from typing import Any

from defusedxml import ElementTree as ET

from openviking.parse.parsers.matlab._zip import read_xml_member
from openviking.parse.parsers.matlab.naming import stamped
from openviking.parse.parsers.matlab.requirements import parse_requirements_container

_W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


def _scalar(text: str | None) -> str:
    return (text or "").strip()


def _xml_value(element) -> Any:
    """Convert one SLDD ``P`` payload into a scalar or a nested object."""
    children = [child for child in list(element) if child.tag in {"Element", "Object", "Cell"}]
    if not children:
        return _scalar(element.text)
    if len(children) == 1:
        return _xml_object(children[0])
    return {"items": [_xml_object(child) for child in children]}


def _xml_object(element) -> dict[str, Any]:
    """Recursively keep an SLDD object's class, fields and order."""
    node: dict[str, Any] = {"class": element.get("Class", element.tag)}
    dimension = element.get("Dimension")
    if dimension:
        node["dimension"] = dimension
    for prop in element.findall("./P"):
        name = prop.get("Name")
        if not name:
            continue
        value = _xml_value(prop)
        if prop.get("Dimension"):
            value = {
                "dimension": prop.get("Dimension"),
                "class": prop.get("Class", ""),
                "value": value,
            }
        node[name] = value
    return node


def _metadata(archive: zipfile.ZipFile) -> dict[str, str]:
    meta: dict[str, str] = {}
    for name in ("metadata/mwcoreProperties.xml", "metadata/coreProperties.xml"):
        if name not in archive.namelist():
            continue
        try:
            root = ET.fromstring(read_xml_member(archive, name))
        except (ET.ParseError, ValueError):
            continue
        for element in root.iter():
            tag = element.tag.rsplit("}", 1)[-1]
            if tag in {"matlabRelease", "creator", "description", "created", "modified"}:
                text = _scalar(element.text)
                if text:
                    meta[tag] = text
    return meta


def parse_sldd_tree(path: str | Path) -> dict[str, Any]:
    """SLDD -> dictionary tree, preserving Bus/ConfigSet nesting and references."""
    path = Path(path)
    try:
        with zipfile.ZipFile(path) as archive:
            chunks = sorted(
                name
                for name in archive.namelist()
                if name.startswith("data/") and name.endswith(".xml")
            )
            roots = [ET.fromstring(read_xml_member(archive, name)) for name in chunks]
            metadata = _metadata(archive)
    except zipfile.BadZipFile as exc:
        raise ValueError(f"Not a valid SLDD archive: {path.name}") from exc
    if not roots:
        raise ValueError(f"SLDD archive contains no data XML: {path.name}")

    entries: list[dict[str, Any]] = []
    references: list[str] = []
    for root in roots:
        for obj in root.findall("./Object"):
            obj_class = obj.get("Class", "")
            if obj_class == "DD.DICTIONARYREFERENCE":
                for prop in obj.findall("./P"):
                    if prop.get("Name") == "Subdictionary":
                        reference = _scalar(prop.text)
                        if reference and reference not in references:
                            references.append(reference)
                continue
            if obj_class != "DD.ENTRY":
                continue
            props = {p.get("Name"): p for p in obj.findall("./P") if p.get("Name")}
            entry: dict[str, Any] = {
                "name": _scalar(props["Name"].text) if "Name" in props else "未命名",
            }
            if "UUID" in props:
                entry["uuid"] = _scalar(props["UUID"].text)
            if "Namespace" in props:
                entry["namespace"] = _scalar(props["Namespace"].text)
            if "LastMod" in props:
                entry["last_modified"] = _scalar(props["LastMod"].text)
            if "LastModBy" in props:
                entry["last_modified_by"] = _scalar(props["LastModBy"].text)
            if "IsDerived" in props:
                entry["derived"] = _scalar(props["IsDerived"].text) in {"1", "true"}
            value = props.get("Value")
            if value is not None:
                # A plain numeric value stores its shape and class on the P itself.
                entry["value_dimension"] = value.get("Dimension") or ""
                entry["value_class"] = value.get("Class") or ""
                payload = [child for child in list(value) if child.tag in {"Element", "Object"}]
                entry["value"] = _xml_object(payload[0]) if payload else _scalar(value.text)
            entries.append(entry)

    counts: dict[str, int] = {}
    for entry in entries:
        value = entry.get("value")
        class_name = value.get("class", "未知") if isinstance(value, dict) else "未知"
        counts[class_name] = counts.get(class_name, 0) + 1
    return {
        "schema": "ov.matlab.sldd/1",
        "dictionary": path.stem,
        "release": metadata.get("matlabRelease", ""),
        "entries": entries,
        "entry_count": len(entries),
        "classes": counts,
        "references": references,
        "metadata": metadata,
    }


def _paragraph_text(paragraph) -> str:
    return "".join(node.text or "" for node in paragraph.iter(_W + "t"))


def _paragraph_style(paragraph) -> str:
    style_node = paragraph.find("./" + _W + "pPr/" + _W + "pStyle")
    if style_node is None:
        style_node = paragraph.find(".//" + _W + "pStyle")
    return style_node.get(_W + "val", "text") if style_node is not None else "text"


def _markdown_paragraph(paragraph, text: str) -> str:
    """Keep one Live Script paragraph as the Markdown a reader would expect."""
    style = _paragraph_style(paragraph)
    if style == "title":
        return f"# {text}"
    heading = re.fullmatch(r"heading([1-6])?", style)
    if heading:
        level = 2 if heading.group(1) is None else min(6, int(heading.group(1)) + 1)
        return f"{'#' * level} {text}"
    if style.lower().startswith("tocheading"):
        return f"## {text}"
    if paragraph.find("./" + _W + "pPr/" + _W + "numPr") is not None:
        return f"- {text}"
    return text


def _mlx_blocks(
    archive: zipfile.ZipFile,
) -> tuple[list[dict[str, Any]], dict[int, tuple[int, int]]]:
    """Document blocks in document order, with the code line range of each.

    Consecutive Markdown paragraphs stay in one block, so a heading and the text
    under it are not split. Code blocks record their cumulative code line range,
    which is what ``matlab/output.xml`` line numbers refer to.
    """
    document = ET.fromstring(read_xml_member(archive, "matlab/document.xml"))
    blocks: list[dict[str, Any]] = []
    code_ranges: dict[int, tuple[int, int]] = {}
    markdown: list[str] = []
    code_line = 0

    def flush_markdown() -> None:
        if markdown:
            blocks.append({"type": "markdown", "content": "\n\n".join(markdown)})
            markdown.clear()

    for paragraph in document.iter(_W + "p"):
        text = _paragraph_text(paragraph)
        style = _paragraph_style(paragraph)
        if style == "code":
            flush_markdown()
            lines = text.count("\n") + 1 if text else 0
            start = code_line + 1
            code_line += lines
            if not text:
                continue
            if blocks and blocks[-1]["type"] == "code":
                blocks[-1]["content"] += "\n" + text
                code_ranges[len(blocks) - 1] = (code_ranges[len(blocks) - 1][0], code_line)
            else:
                blocks.append({"type": "code", "content": text})
                code_ranges[len(blocks) - 1] = (start, code_line)
            continue
        if not text.strip():
            if paragraph.find("./" + _W + "pPr/" + _W + "sectPr") is not None:
                flush_markdown()
            continue
        markdown.append(_markdown_paragraph(paragraph, text.strip()))
    flush_markdown()
    return blocks, code_ranges


def _mlx_output_blocks(
    archive: zipfile.ZipFile,
) -> tuple[list[dict[str, Any]], dict[str, bytes], list[tuple[int, int]]]:
    """Saved outputs in document order, with the code lines they cover."""
    if "matlab/output.xml" not in archive.namelist():
        return [], {}, []
    root = ET.fromstring(read_xml_member(archive, "matlab/output.xml"))
    outputs: list[dict[str, Any]] = []
    spans: list[tuple[int, int]] = []
    files: dict[str, bytes] = {}
    image_index = 0
    for element in root.iter("element"):
        kind = (element.findtext("type") or "").strip()
        data = element.find("outputData")
        if data is None:
            continue
        block: dict[str, Any] | None = None
        if kind == "text":
            text = (data.findtext("text") or "").strip("\n")
            if text.strip():
                block = {"type": "output", "content": text, "media": "text"}
        elif kind == "figure":
            uri = (data.findtext("figureUri") or "").strip()
            match = re.match(r"data:image/([a-zA-Z0-9+.-]+);base64,(.+)", uri, re.DOTALL)
            if match:
                image_index += 1
                image_type = match.group(1).replace("jpeg", "jpg")
                name = f"outputs/figure_{image_index:03d}.{image_type}"
                files[name] = base64.b64decode(match.group(2))
                block = {"type": "output", "content": name, "media": "image"}
        else:
            text = " ".join(
                _scalar(node.text) for node in data.iter() if _scalar(node.text)
            )
            if text:
                block = {"type": "output", "content": text, "media": kind or "value"}
        if block is None:
            continue
        numbers = [
            int(item.text)
            for item in element.findall("lineNumbers/element")
            if (item.text or "").strip().isdigit()
        ]
        outputs.append(block)
        spans.append((min(numbers), max(numbers)) if numbers else (0, 0))
    return outputs, files, spans


def _mlx_attach_outputs(
    blocks: list[dict[str, Any]],
    code_ranges: dict[int, tuple[int, int]],
    outputs: list[dict[str, Any]],
    spans: list[tuple[int, int]],
) -> list[dict[str, Any]]:
    """Place each output right after the code block whose lines produced it."""
    by_block: dict[int, list[dict[str, Any]]] = {}
    trailing: list[dict[str, Any]] = []
    for output, span in zip(outputs, spans, strict=False):
        target: int | None = None
        for index, (start, end) in code_ranges.items():
            if start <= span[1] <= end:
                target = index
        if target is None:
            for index, (start, _) in code_ranges.items():
                if start <= span[1]:
                    target = index
        if target is None:
            trailing.append(output)
        else:
            by_block.setdefault(target, []).append(output)
    ordered: list[dict[str, Any]] = list(trailing)
    for index, block in enumerate(blocks):
        ordered.append(block)
        ordered.extend(by_block.get(index, []))
    return ordered


def parse_mlx_notebook(path: str | Path) -> tuple[dict[str, Any], dict[str, bytes]]:
    """Live Script -> the document's own blocks: code, markdown and output.

    The three block types share the ``type`` and ``content`` fields, outputs sit
    right after the code block they belong to, and figures are saved next to the
    notebook and referenced from the block's content.
    """
    path = Path(path)
    try:
        with zipfile.ZipFile(path) as archive:
            blocks, code_ranges = _mlx_blocks(archive)
            outputs, files, spans = _mlx_output_blocks(archive)
            metadata = _metadata(archive)
    except zipfile.BadZipFile as exc:
        raise ValueError(f"Not a valid MLX archive: {path.name}") from exc
    except KeyError as exc:
        raise ValueError(f"MLX archive has no matlab/document.xml: {path.name}") from exc
    blocks = _mlx_attach_outputs(blocks, code_ranges, outputs, spans)
    if files:
        # Saved figures sit under ``outputs/`` and are referenced from the block
        # that produced them; stamping the source suffix keeps both in step.
        mapping = {name: stamped(path, name) for name in files}
        for block in blocks:
            content = block.get("content")
            if isinstance(content, str) and content in mapping:
                block["content"] = mapping[content]
        files = {mapping[name]: data for name, data in files.items()}
    counts = {"code": 0, "markdown": 0, "output": 0}
    for block in blocks:
        counts[block["type"]] = counts.get(block["type"], 0) + 1
    return (
        {
            "schema": "ov.matlab.notebook/1",
            "file": path.name,
            "name": path.stem,
            "release": metadata.get("matlabRelease", ""),
            "blocks": blocks,
            "block_count": len(blocks),
            "counts": counts,
            "metadata": metadata,
        },
        files,
    )


def _mat_scalar(value: Any) -> Any:
    import numpy as np

    if isinstance(value, np.void) and value.dtype.names:
        return {field: _mat_scalar(value[field]) for field in value.dtype.names}
    if isinstance(value, np.ndarray):
        if value.dtype.names:
            items = [_mat_object(item) for item in value.flat]
            return items[0] if len(items) == 1 else items
        if value.dtype == object:
            return [_mat_scalar(item) for item in value.flat]
        if value.ndim == 0:
            return _mat_scalar(value.item())
        if value.ndim <= 2 and value.size <= 20000:
            return value.tolist()
        return {
            "shape": list(value.shape),
            "dtype": str(value.dtype),
            "omitted_values": int(value.size),
        }
    if isinstance(value, (np.floating, np.integer, np.bool_)):
        return value.item()
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    if isinstance(value, complex):
        return {"real": value.real, "imag": value.imag}
    return value


def _mat_object(value: Any) -> Any:
    fields = getattr(value, "_fieldnames", None)
    if fields:
        return {field: _mat_scalar(getattr(value, field)) for field in fields}
    return _mat_scalar(value)


def _element_tree(element, depth: int = 0, max_depth: int = 40) -> dict[str, Any]:
    node: dict[str, Any] = {"tag": element.tag.rsplit("}", 1)[-1]}
    if element.attrib:
        node["attributes"] = dict(element.attrib)
    text = _scalar(element.text)
    if text:
        node["text"] = text
    if depth < max_depth:
        children = [_element_tree(child, depth + 1, max_depth) for child in list(element)]
        if children:
            node["children"] = children
    return node


def _xml_members(archive: zipfile.ZipFile) -> list[dict[str, Any]]:
    documents: list[dict[str, Any]] = []
    for name in sorted(archive.namelist()):
        if not name.lower().endswith((".xml", ".rels")) or name.endswith("/"):
            continue
        try:
            root = ET.fromstring(read_xml_member(archive, name))
        except (ET.ParseError, ValueError):
            continue
        documents.append({"member": name, "root": _element_tree(root)})
    return documents


def _local_tag(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _xml_dict(element) -> dict[str, Any]:
    node: dict[str, Any] = {}
    if element.attrib:
        node["attributes"] = dict(element.attrib)
    text = _scalar(element.text)
    if text:
        node["text"] = text
    for child in list(element):
        key = _local_tag(child.tag)
        value = _xml_dict(child)
        if key in node:
            if not isinstance(node[key], list):
                node[key] = [node[key]]
            node[key].append(value)
        else:
            node[key] = value
    return node


def _find_first(node: Any, name: str) -> Any:
    if isinstance(node, dict):
        for key, value in node.items():
            if key == name:
                return value
            found = _find_first(value, name)
            if found is not None:
                return found
    elif isinstance(node, list):
        for item in node:
            found = _find_first(item, name)
            if found is not None:
                return found
    return None


def _flat_values(node: Any, names: set[str]) -> list[Any]:
    found: list[Any] = []
    if isinstance(node, dict):
        for key, value in node.items():
            if key in names:
                found.append(value)
            found.extend(_flat_values(value, names))
    elif isinstance(node, list):
        for item in node:
            found.extend(_flat_values(item, names))
    return found


MLDATX_SCHEMA = "ov.matlab.mldatx/2"

# A ``.mldatx`` is a ZIP container that three different tools write: Simulink
# Test (suite and case XML), the Simulation Data Inspector (run settings, the
# signals a session viewed and its Parquet data chunks) and plain MATLAB
# session archives. Reading it one way for all three loses whatever does not
# match that shape, so the member names decide which reader runs.
_SDI_ROOTS = ("runs/", "views/", "parquet/")
_SDI_MEMBER_LIMIT = 4 * 1024 * 1024


def _member_bytes(
    archive: zipfile.ZipFile, name: str, limit: int = _SDI_MEMBER_LIMIT
) -> bytes | None:
    """One member's bytes, or None when it is bigger than the reader accepts."""
    info = archive.getinfo(name)
    if info.file_size > limit:
        return None
    with archive.open(info) as stream:
        return stream.read(limit + 1)


def _member_json(archive: zipfile.ZipFile, name: str) -> Any:
    """One JSON member; None when absent, too large or not JSON."""
    try:
        data = _member_bytes(archive, name)
    except KeyError:
        return None
    if data is None or len(data) > _SDI_MEMBER_LIMIT:
        return None
    try:
        return json.loads(data.decode("utf-8", errors="replace"))
    except ValueError:
        return None


def _container_kind(member_names: list[str], root_tags: set[str]) -> str:
    """Which of the three writers produced this container."""
    if root_tags & {"TestSuiteDefinition", "TestCaseDefinition", "TestSuite", "TestCase"}:
        return "simulink-test"
    if any(name.startswith(_SDI_ROOTS) for name in member_names):
        return "sdi"
    return "generic"


def parse_mldatx(path: str | Path) -> dict[str, Any]:
    """A ``.mldatx`` container, read according to the members it holds."""
    path = Path(path)
    if not zipfile.is_zipfile(path):
        return {
            "schema": MLDATX_SCHEMA,
            "file": path.name,
            "kind": "unknown",
            "members": [],
            "suites": [],
            "tests": [],
            "boundary": "Not a ZIP container; no structure was readable.",
        }
    with zipfile.ZipFile(path) as archive:
        members = [
            {"name": info.filename, "bytes": info.file_size}
            for info in sorted(archive.infolist(), key=lambda item: item.filename)
            if not info.is_dir()
        ]
        raw_xml: dict[str, bytes] = {}
        root_tags: set[str] = set()
        for name in archive.namelist():
            if not name.endswith(".xml") or name.startswith("metadata/"):
                continue
            raw_xml[name] = read_xml_member(archive, name)
            try:
                root_tags.add(_local_tag(ET.fromstring(raw_xml[name]).tag))
            except ET.ParseError:
                continue
        kind = _container_kind([member["name"] for member in members], root_tags)
        if kind == "sdi":
            return _sdi_payload(path.name, archive, members)
    return _test_payload(path.name, members, raw_xml, kind)


def _test_payload(
    file_name: str,
    members: list[dict[str, Any]],
    raw_xml: dict[str, bytes],
    kind: str = "simulink-test",
) -> dict[str, Any]:
    """Simulink Test container -> suites, cases, inputs, criteria and results."""
    suites_by_path: dict[str, dict[str, Any]] = {}
    case_documents: list[tuple[str, dict[str, Any], str]] = []
    generic_tests: list[dict[str, Any]] = []
    for member, raw in sorted(raw_xml.items()):
        try:
            root = ET.fromstring(raw)
        except ET.ParseError:
            continue
        document = _xml_dict(root)
        root_tag = _local_tag(root.tag)
        if root_tag == "TestSuiteDefinition":
            model = document.get("model", {})
            if isinstance(model, list):
                model = model[0] if model else {}
            suite_path = str(Path(member).parent)
            suites_by_path[suite_path] = {
                "name": (model.get("Name") or {}).get("text", ""),
                "uuid": (model.get("UUID") or {}).get("text", ""),
                "description": (model.get("Description") or {}).get("text", ""),
                "enabled": (model.get("Enabled") or {}).get("text", ""),
                "location": (model.get("Location") or {}).get("text", ""),
                "member": member,
                "parent": None,
                "cases": [],
            }
        elif root_tag == "TestCaseDefinition":
            case_documents.append((str(Path(member).parent), document, member))
        # Keep a compact flat index for callers that only scan tags.
        stack = [root]
        while stack:
            element = stack.pop()
            tag = _local_tag(element.tag)
            if "suit" in tag.lower() or "case" in tag.lower() or "result" in tag.lower():
                attributes = dict(element.attrib)
                label = attributes.get("name") or attributes.get("Name") or _scalar(element.text)
                generic_tests.append(
                    {
                        "tag": tag,
                        "name": _scalar(label)[:300],
                        "attributes": attributes,
                        "text": _scalar(element.text)[:2000],
                        "member": member,
                    }
                )
            stack.extend(list(element))

    for suite_path, suite in suites_by_path.items():
        parent = None
        for candidate in suites_by_path:
            if candidate != suite_path and suite_path.startswith(candidate + "/"):
                if parent is None or len(candidate) > len(parent):
                    parent = candidate
        suite["parent"] = suites_by_path[parent]["name"] if parent else None

    for suite_path, document, member in case_documents:
        model = document.get("model", {})
        if isinstance(model, list):
            model = model[0] if model else {}
        permutation = _find_first(document, "TestCasePermutationDefinition") or {}
        criteria = document.get("Criteria") or {}
        results = _flat_values(document, {"Result", "ResultStatus", "Verdict", "Outcome"})
        statuses = [
            item.get("text") if isinstance(item, dict) else _scalar(str(item))
            for item in results
        ]
        case = {
            "name": (model.get("Name") or {}).get("text", ""),
            "hierarchy": (model.get("Hiearchy") or {}).get("text", ""),
            "description": (model.get("Description") or {}).get("text", ""),
            "enabled": (model.get("Enabled") or {}).get("text", ""),
            "uuid": (model.get("UUID") or {}).get("text", ""),
            "type": (model.get("TestCaseType") or {}).get("text", ""),
            "member": member,
            "inputs": permutation,
            "criteria": criteria,
            "results": statuses,
            "definition": document,
        }
        suite = suites_by_path.get(suite_path)
        if suite is None:
            suite = {
                "name": suite_path.split("/")[-1] if suite_path else "tests",
                "uuid": "",
                "description": "",
                "enabled": "",
                "location": "",
                "member": f"{suite_path}/TestSuiteInfo.xml",
                "parent": None,
                "cases": [],
            }
            suites_by_path[suite_path] = suite
        suite["cases"].append(case)

    suites = list(suites_by_path.values())
    # Test data held in non-XML members is listed, not decoded; the parse tells
    # the caller when the container holds more than the XML it read.
    unparsed_members = [
        member["name"]
        for member in members
        if not member["name"].lower().endswith((".xml", ".rels"))
    ]
    boundary = "Static test structure and results; tests are not executed."
    if kind == "generic":
        boundary = (
            "No Simulink Test or Simulation Data Inspector member was found; only the "
            "member index and the readable XML were captured. What the archive is for "
            "is left to the description stage."
        )
    return {
        "schema": MLDATX_SCHEMA,
        "file": file_name,
        "kind": kind,
        "members": members,
        "unparsed_member_count": len(unparsed_members),
        "unparsed_members": unparsed_members[:20],
        "suites": suites,
        "tests": generic_tests,
        "coverage": {
            "suites": len(suites),
            "cases": sum(len(suite["cases"]) for suite in suites),
        },
        "boundary": boundary,
    }


def _sdi_number(value: Any) -> float | int | None:
    """A number from the session file, or None for anything else.

    The file writes some settings as numbers and others as numeric strings
    (the solver's maximum step, for one), so both forms are accepted.
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return value
    if isinstance(value, str):
        try:
            number = float(value)
        except ValueError:
            return None
        return int(number) if number.is_integer() else number
    return None


def _sdi_color(element) -> str:
    """``#RRGGBB`` from the ``<Color><r>…`` values the viewer stores."""
    channels = []
    for name in ("r", "g", "b"):
        raw = element.findtext(name)
        try:
            value = float(raw) if raw is not None else 0.0
        except ValueError:
            value = 0.0
        channels.append(max(0, min(255, round(value * 255))))
    return "#{:02X}{:02X}{:02X}".format(*channels)


def _sdi_runs(
    archive: zipfile.ZipFile, members: list[dict[str, Any]], names: list[str]
) -> list[dict[str, Any]]:
    """Run settings of the session: model, solver, time span and wall clock."""
    raw = _member_json(archive, "runs/sdi_run_data.json")
    if not isinstance(raw, list):
        return []
    storage: dict[int, list[dict[str, Any]]] = {}
    for name in names:
        if not (name.startswith("runs/parquetSignalStorageMetadataRun") and name.endswith(".json")):
            continue
        run_id_text = name[len("runs/parquetSignalStorageMetadataRun") : -len(".json")]
        records = _member_json(archive, name)
        if not run_id_text.isdigit() or not isinstance(records, list):
            continue
        storage[int(run_id_text)] = [
            {"signal_id": record.get("signalId"), "data": record.get("dataStorageId")}
            for record in records
            if isinstance(record, dict)
        ]
    runs: list[dict[str, Any]] = []
    for record in raw:
        if not isinstance(record, dict):
            continue
        info = record.get("OutputMetaData") or {}
        run_id = record.get("id")
        run: dict[str, Any] = {"id": run_id}
        for key, source in (
            ("model", "Model"),
            ("model_version", "ModelVersion"),
            ("matlab_version", "SLVersion"),
            ("platform", "Platform"),
            ("machine", "MachineName"),
            ("user", "UserID"),
            ("stop_event", "StopEventDescription"),
        ):
            value = _scalar(info.get(source))
            if value:
                run[key] = value
        solver = {
            "name": _scalar(info.get("SolverName")),
            "type": _scalar(info.get("SolverType")),
            "max_step": _sdi_number(info.get("SolverMaxStepSize")),
        }
        run["solver"] = {key: value for key, value in solver.items() if value not in (None, "")}
        for key, source in (
            ("start_time", "StartTime"),
            ("stop_time", "StopTime"),
            ("simulated_time", "SimTime"),
            ("total_time", "TotalTime"),
            ("update_time", "UpdateTime"),
            ("terminate_time", "TermTime"),
        ):
            value = _sdi_number(info.get(source))
            if value is not None:
                run[key] = value
        recorded = _sdi_number(record.get("Date"))
        if recorded is not None:
            from datetime import datetime, timezone

            run["recorded_at"] = datetime.fromtimestamp(
                float(recorded), tz=timezone.utc
            ).isoformat()
        if isinstance(run_id, int) and storage.get(run_id):
            run["stored_signals"] = storage[run_id]
        runs.append(run)
    return runs


def _sdi_signals(archive: zipfile.ZipFile) -> list[dict[str, Any]]:
    """The signals the session had checked, with the block each one came from."""
    raw = _member_bytes(archive, "views/sdi_checked_signals.xml")
    if raw is None:
        return []
    try:
        root = ET.fromstring(raw)
    except ET.ParseError:
        return []
    signals: list[dict[str, Any]] = []
    for element in root.findall("./Signals/*"):
        name = _scalar(element.findtext("SignalName")) or _scalar(element.findtext("LeafPath"))
        if not name and element.find("BlockPath") is None:
            continue
        signal: dict[str, Any] = {"name": name or "unnamed signal"}
        block = [
            _scalar(item.text)
            for item in element.findall("./BlockPath/Element")
            if _scalar(item.text)
        ]
        if block:
            signal["block_path"] = block[0]
        port = _scalar(element.findtext("Port"))
        if port.isdigit():
            signal["port"] = int(port)
        plots = [
            int(item.text)
            for item in element.findall("./Plots/Element")
            if _scalar(item.text).isdigit()
        ]
        if plots:
            signal["plots"] = plots
        color = element.find("Color")
        if color is not None:
            signal["color"] = _sdi_color(color)
        signal_id = _scalar(element.findtext("ID"))
        if signal_id.isdigit():
            signal["id"] = int(signal_id)
        signals.append(signal)
    return signals


def _sdi_views(archive: zipfile.ZipFile) -> list[dict[str, Any]]:
    """Plot ranges of the session's subplots."""
    raw = _member_bytes(archive, "views/sdi_view_meta_data.xml")
    if raw is None:
        return []
    try:
        root = ET.fromstring(raw)
    except ET.ParseError:
        return []
    views: list[dict[str, Any]] = []
    for element in root.findall("./SubPlots/*"):
        view: dict[str, Any] = {}
        view_id = _scalar(element.findtext("ID"))
        if view_id.isdigit():
            view["id"] = int(view_id)
        limits: dict[str, float] = {}
        for key, names_ in (
            ("time_range", ("Tmin", "Tmax")),
            ("value_range", ("Ymin", "Ymax")),
        ):
            try:
                pair = [float(element.findtext(item)) for item in names_]
            except (TypeError, ValueError):
                continue
            limits[key] = pair
        view.update(limits)
        visualization = _scalar(element.findtext("visualizationID"))
        if visualization:
            view["visualization"] = visualization
        if not view:
            continue
        views.append(view)
    return views


def _sdi_payload(
    file_name: str, archive: zipfile.ZipFile, members: list[dict[str, Any]]
) -> dict[str, Any]:
    """Simulation Data Inspector session: runs, viewed signals and plot ranges.

    The measurements themselves are Parquet chunks the session points at. They
    are counted and kept as the original archive, not decoded here: the chunks
    repeat the run's whole sample set, which the resource tree does not need
    twice.
    """
    names = [member["name"] for member in members]
    runs = _sdi_runs(archive, members, names)
    signals = _sdi_signals(archive)
    views = _sdi_views(archive)
    inspect = _member_json(archive, "runs/sdi_inspect.json")
    compression = {
        "enabled": (_member_json(archive, "compression/compression_flag.json") or {}).get(
            "CompressionFlag"
        ),
        "algorithm": (_member_json(archive, "compression/compression_type.json") or {}).get(
            "CompressionType"
        ),
        "points_in_runs": (_member_json(archive, "compression/num_points_for_load.json") or {}).get(
            "NumPointsInRuns"
        ),
    }
    compression = {key: value for key, value in compression.items() if value is not None}
    chunks = [member for member in members if member["name"].startswith("parquet/")]
    read_members = {
        "runs/sdi_run_data.json",
        "runs/sdi_inspect.json",
        "views/sdi_checked_signals.xml",
        "views/sdi_view_meta_data.xml",
        "compression/compression_flag.json",
        "compression/compression_type.json",
        "compression/num_points_for_load.json",
        "[Content_Types].xml",
    }
    unparsed = [
        member["name"]
        for member in members
        if member["name"] not in read_members
        and not member["name"].endswith(".rels")
        and not member["name"].startswith("metadata/")
        and not (member["name"].startswith("runs/") and member["name"].endswith(".json"))
        and not (member["name"].startswith("max_points/") and member["name"].endswith(".points"))
    ]
    payload: dict[str, Any] = {
        "schema": MLDATX_SCHEMA,
        "file": file_name,
        "kind": "sdi",
        "members": members,
        "runs": runs,
        "signals": signals,
        "views": views,
        "unparsed_member_count": len(unparsed),
        "unparsed_members": unparsed[:20],
        "suites": [],
        "tests": [],
        "coverage": {
            "runs": len(runs),
            "signals": len(signals),
            "views": len(views),
        },
        "boundary": (
            "Simulation Data Inspector session: run settings, checked signals and plot "
            "ranges. Signal samples stay in Parquet chunks; they are counted, not decoded."
        ),
    }
    if isinstance(inspect, dict) and inspect:
        payload["inspect"] = {
            key: inspect[key]
            for key in ("currentRunID", "inspectRuns")
            if inspect.get(key) is not None
        }
    if compression:
        payload["compression"] = compression
    if chunks:
        payload["signal_data"] = {
            "format": "parquet",
            "chunks": len(chunks),
            "bytes": sum(member["bytes"] for member in chunks),
        }
    return payload


def _node_text(node: dict[str, Any]) -> str:
    parts = [node.get("text", "")]
    for child in node.get("children", []):
        parts.append(_node_text(child))
    return " ".join(part for part in parts if part).strip()


def _requirement_nodes(documents: list[dict[str, Any]]) -> tuple[list, list]:
    requirements: list[dict[str, Any]] = []
    links: list[dict[str, Any]] = []
    for document in documents:
        stack = [document["root"]]
        while stack:
            node = stack.pop()
            tag = node["tag"].lower()
            attributes = node.get("attributes", {})
            text = _scalar(node.get("text", ""))
            if tag in {"requirements", "slreq.requirements"}:
                stack.extend(node.get("children", []))
                continue
            if "link" in tag or "trace" in tag:
                links.append(
                    {
                        "tag": node["tag"],
                        "attributes": attributes,
                        "text": text[:2000],
                        "member": document["member"],
                    }
                )
            elif "requirement" in tag or "justification" in tag:
                requirements.append(
                    {
                        "id": attributes.get("id") or attributes.get("ID") or attributes.get("sid"),
                        "tag": node["tag"],
                        "attributes": attributes,
                        "text": _node_text(node)[:4000],
                        "member": document["member"],
                    }
                )
            stack.extend(node.get("children", []))
    return requirements, links


def parse_requirement_set(path: str | Path) -> dict[str, Any]:
    """Requirement set or requirement link set -> JSON requirements and links."""
    path = Path(path)
    suffix = path.suffix.lower()
    if zipfile.is_zipfile(path):
        with zipfile.ZipFile(path) as archive:
            if "slrequirements/data.xml" in archive.namelist():
                return parse_requirements_container(path)
    if not zipfile.is_zipfile(path):
        documents = [
            {
                "member": path.name,
                "root": _element_tree(ET.fromstring(path.read_bytes())),
            }
        ]
        members: list[dict[str, Any]] = [{"name": path.name, "bytes": path.stat().st_size}]
    else:
        with zipfile.ZipFile(path) as archive:
            members = [
                {"name": info.filename, "bytes": info.file_size}
                for info in sorted(archive.infolist(), key=lambda item: item.filename)
                if not info.is_dir()
            ]
            documents = _xml_members(archive)
    requirements, links = _requirement_nodes(documents)
    return {
        "schema": "ov.matlab.requirements/1",
        "file": path.name,
        "kind": "requirement-links" if suffix == ".slmx" else "requirements",
        "members": members,
        "requirements": requirements,
        "links": links,
        "documents": documents,
        "boundary": "Static requirement text and links; implementation status is not judged.",
    }


# App Designer keeps one design record per component in
# ``appdesigner/appModel.mat``: a struct with the component's code name and the
# code that creates and configures it. The first line is the constructor
# (``app.ad_CODENAME_ad = uibutton(app.ad_PARENTCODENAME_ad, 'push');``) and
# every following line sets one property.
_MLAPP_COMPONENT_FIELDS = frozenset({"CodeName", "ComponentCode"})
_MLAPP_CONTAINER_TYPES = frozenset(
    {
        "uifigure",
        "uipanel",
        "uibuttongroup",
        "uicontainer",
        "uitab",
        "uitabgroup",
        "uigridlayout",
        "uiflowcontainer",
        "uisplitpane",
    }
)


# App Designer constructor for each MATLAB component class, so a serialized
# object can be named even when its design record is missing.
_MLAPP_TYPE_BY_CLASS = {
    "matlab.ui.Figure": "uifigure",
    "matlab.ui.container.ContextMenu": "uicontextmenu",
    "matlab.ui.container.Menu": "uimenu",
    "matlab.ui.container.Panel": "uipanel",
    "matlab.ui.container.ButtonGroup": "uibuttongroup",
    "matlab.ui.container.TabGroup": "uitabgroup",
    "matlab.ui.container.Tab": "uitab",
    "matlab.ui.container.GridLayout": "uigridlayout",
    "matlab.ui.container.internal.UIContainer": "uicontainer",
    "matlab.ui.control.Label": "uilabel",
    "matlab.ui.control.Button": "uibutton",
    "matlab.ui.control.Switch": "uiswitch",
    "matlab.ui.control.Slider": "uislider",
    "matlab.ui.control.RadioButton": "uiradiobutton",
    "matlab.ui.control.ToggleButton": "uitogglebutton",
    "matlab.ui.control.CheckBox": "uicheckbox",
    "matlab.ui.control.EditField": "uieditfield",
    "matlab.ui.control.NumericEditField": "uieditfield",
    "matlab.ui.control.TextArea": "uitextarea",
    "matlab.ui.control.DropDown": "uidropdown",
    "matlab.ui.control.ListBox": "uilistbox",
    "matlab.ui.control.Table": "uitable",
    "matlab.ui.control.Lamp": "uilamp",
    "matlab.ui.control.Knob": "uiknob",
    "matlab.ui.control.DiscreteKnob": "uiknob",
    "matlab.ui.control.Spinner": "uispinner",
    "matlab.ui.control.Image": "uiimage",
    "matlab.ui.control.HTML": "uihtml",
    "matlab.ui.control.ColorPicker": "uicolorpicker",
    "matlab.ui.control.DatePicker": "uidatepicker",
}


def _strings_in(value: Any) -> list[str]:
    """Every string inside a nested cell/struct value, in order."""
    import numpy as np

    if value is None:
        return []
    if isinstance(value, np.ndarray):
        if value.dtype == object:
            found: list[str] = []
            for item in value.ravel():
                found.extend(_strings_in(item))
            return found
        if value.dtype.kind in {"U", "S"}:
            return [str(item) for item in value.ravel() if str(item)]
        return []
    if isinstance(value, str):
        return [value] if value else []
    return []


def _split_matlab(text: str, separators: str) -> list[str]:
    """Split on top-level separators, keeping quoted strings and brackets whole."""
    parts: list[str] = []
    buffer: list[str] = []
    quote = False
    depth = 0
    index = 0
    while index < len(text):
        char = text[index]
        if char == "'":
            if quote and index + 1 < len(text) and text[index + 1] == "'":
                buffer.extend(["'", "'"])
                index += 2
                continue
            quote = not quote
            buffer.append(char)
        elif quote:
            buffer.append(char)
        elif char in "([{":
            depth += 1
            buffer.append(char)
        elif char in ")]}":
            depth = max(0, depth - 1)
            buffer.append(char)
        elif char in separators and depth == 0:
            parts.append("".join(buffer))
            buffer = []
        else:
            buffer.append(char)
        index += 1
    parts.append("".join(buffer))
    return [part.strip() for part in parts if part.strip()]


def _matlab_number(token: str) -> Any:
    text = token.strip()
    try:
        return int(text)
    except ValueError:
        pass
    try:
        return float(text)
    except ValueError:
        return token


def _matlab_value(text: str) -> Any:
    """A design-time property value as JSON: string, number, boolean or list."""
    value = text.strip().rstrip(";").strip()
    if not value:
        return None
    if len(value) >= 2 and value[0] == "'" and value[-1] == "'":
        return value[1:-1].replace("''", "'")
    if value in {"true", "false"}:
        return value == "true"
    if value.startswith("{") and value.endswith("}"):
        return [_matlab_value(part) for part in _split_matlab(value[1:-1], ",;")]
    if value.startswith("[") and value.endswith("]"):
        rows = _split_matlab(value[1:-1], ";")
        parsed = [
            [_matlab_value(token) for token in _split_matlab(row, ",")] if "," in row
            else [_matlab_value(token) for token in row.split()]
            for row in rows
        ]
        return parsed[0] if len(parsed) == 1 else parsed
    return _matlab_number(value)


def _mlapp_position(properties: dict[str, Any]) -> list[float] | None:
    for key in ("Position", "InnerPosition", "OuterPosition"):
        value = properties.get(key)
        if isinstance(value, list) and len(value) >= 4:
            numbers = [item for item in value[:4] if isinstance(item, (int, float))]
            if len(numbers) == 4:
                return [float(item) for item in numbers]
    return None


def _mlapp_component(name: str, group: str | None, lines: list[str]) -> dict[str, Any]:
    match = re.search(r"=\s*([A-Za-z_][\w.]*)\s*\(", lines[0]) if lines else None
    properties: dict[str, Any] = {}
    for line in lines[1:]:
        assignment = re.match(r"\s*app\.ad_CODENAME_ad\.([A-Za-z_]\w*)\s*=\s*(.+)$", line)
        if assignment:
            properties[assignment.group(1)] = _matlab_value(assignment.group(2))
    return {
        "name": name,
        "type": match.group(1) if match else "",
        "group_id": group or None,
        "position": _mlapp_position(properties),
        "properties": properties,
        "source": lines[0],
        "children": [],
    }


def _mlapp_tree(nodes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Nest components under the smallest container their position fits.

    App Designer writes each component's ``Position`` relative to the inside of
    its container, so a child is placed under the smallest container whose width
    and height can hold it; components without a position (menus) go under the
    figure. Only used when the ``appModel.mat`` has no MCOS object graph; the
    object graph's own ``SerializableChildren`` properties are exact.
    """
    figure = next((node for node in nodes if node["type"] == "uifigure"), None)
    for node in nodes:
        if node is figure:
            continue
        parent = figure
        position = node["position"]
        if position and len(position) == 4:
            x, y, width, height = position
            closest: tuple[float, dict[str, Any]] | None = None
            for container in nodes:
                if container is node or container["type"] not in _MLAPP_CONTAINER_TYPES:
                    continue
                box = container["position"]
                if not box or len(box) < 4:
                    continue
                if x >= -1 and y >= -1 and x + width <= box[2] + 1 and y + height <= box[3] + 1:
                    area = box[2] * box[3]
                    if closest is None or area < closest[0]:
                        closest = (area, container)
            if closest is not None:
                parent = closest[1]
        if parent is None:
            continue
        parent["children"].append(node)
    roots = [figure] if figure is not None else [node for node in nodes if not any(
        node in container["children"] for container in nodes
    )]
    return roots


def _mlapp_type(record: Any) -> str:
    """The App Designer constructor a design record was generated for."""
    lines = _strings_in(record["ComponentCode"])
    match = re.search(r"=\s*([A-Za-z_][\w.]*)\s*\(", lines[0]) if lines else None
    return match.group(1) if match else ""


def _mlapp_class_type(class_name: str) -> str:
    """App Designer constructor for a MATLAB component class, when known."""
    return _MLAPP_TYPE_BY_CLASS.get(class_name, "")


def _mlapp_record_node(record: Any, class_name: str) -> dict[str, Any]:
    """One component node from its design record."""
    name = (_strings_in(record["CodeName"]) or [""])[0]
    group = (_strings_in(record["GroupId"]) or [None])[0]
    lines = _strings_in(record["ComponentCode"])
    node = _mlapp_component(name, group, lines)
    node["class"] = class_name
    for field in record.dtype.names or ():
        if field in {"CodeName", "GroupId", "ComponentCode"}:
            continue
        text = (_strings_in(record[field]) or [None])[0]
        if text:
            node[field[0].lower() + field[1:]] = text
    return node


def _mlapp_object_node(class_name: str) -> dict[str, Any]:
    """A component with no design record: name it after its MATLAB class."""
    short = class_name.rsplit(".", 1)[-1]
    return {
        "name": short,
        "type": _mlapp_class_type(class_name),
        "class": class_name,
        "group_id": None,
        "position": None,
        "properties": {},
        "source": "",
        "children": [],
    }


def _mlapp_choose_record(records: list[Any], class_name: str) -> Any | None:
    """The record whose constructor matches the object's class, else the first."""
    expected = _mlapp_class_type(class_name)
    if expected:
        for record in records:
            if _mlapp_type(record) == expected:
                return record
    return records[0] if records else None


def _flat_int_words(value: Any) -> list[int]:
    """Flatten a nested array/opaque wrapper (``_ObjectMetadata``) to uint words."""
    import numpy as np

    if isinstance(value, (list, tuple)):
        words: list[int] = []
        for item in value:
            words.extend(_flat_int_words(item))
        return words
    if getattr(value, "dtype", None) is not None:
        if value.dtype == object:
            words = []
            for item in value.ravel():
                words.extend(_flat_int_words(item))
            return words
        return [int(item) for item in np.asarray(value).ravel().tolist()]
    return []

def _mlapp_figure_object(values: dict[str, Any], store: Any) -> int | None:
    """Object id of the app's figure, from ``components.UIFigure`` metadata."""
    from openviking.parse.parsers.matlab.figures import mcos

    components = values.get("components")
    if isinstance(components, object) and getattr(components, "dtype", None) is not None:
        if "UIFigure" in (components.dtype.names or ()):
            figure = components["UIFigure"].ravel()
            if figure.size:
                metadata = figure[0]
                if getattr(metadata, "dtype", None) is not None and metadata.dtype.names:
                    metadata = metadata["_ObjectMetadata"]
                words = _flat_int_words(metadata)
                refs = mcos.object_refs(
                    mcos.Entry(index=-1, kind="metadata", metadata=tuple(words))
                )
                if refs and refs[0] in store.objects:
                    return refs[0]
    for obj in store.objects.values():
        if obj.class_name == "matlab.ui.Figure":
            return obj.id
    return None


def _mlapp_mcos_tree(values: dict[str, Any], payload: Any, store: Any):
    """Component tree from the MCOS object graph, or None when unavailable."""
    from openviking.parse.parsers.matlab.figures import mcos

    figure = _mlapp_figure_object(values, store)
    if figure is None:
        return None
    records = mcos.design_records(payload, store)
    seen: set[int] = set()

    def walk(object_id: int) -> dict[str, Any] | None:
        obj = store.objects.get(object_id)
        if obj is None or object_id in seen:
            return None
        seen.add(object_id)
        record = _mlapp_choose_record(records.get(object_id, []), obj.class_name)
        node = (
            _mlapp_record_node(record, obj.class_name)
            if record is not None
            else _mlapp_object_node(obj.class_name)
        )
        for child in mcos.object_children(payload, store, object_id):
            child_node = walk(child)
            if child_node is not None:
                node["children"].append(child_node)
        return node

    root = walk(figure)
    if root is None:
        return None
    return [root]


def _mlapp_count(nodes: list[dict[str, Any]]) -> int:
    return sum(1 + _mlapp_count(node["children"]) for node in nodes)


def _mlapp_design(
    values: dict[str, Any],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], int, str]:
    """Component tree, design groups, count and status from an appModel.mat."""
    from openviking.parse.parsers.matlab.figures import mcos

    workspace = values.get("__function_workspace__")
    if workspace is None:
        return [], [], 0, "no __function_workspace__ in appdesigner/appModel.mat"
    payload = mcos.read_workspace(workspace)
    components = values.get("components")
    groups: list[dict[str, Any]] = []
    if isinstance(components, object) and getattr(components, "dtype", None) is not None:
        if "Groups" in (components.dtype.names or ()):
            for item in components["Groups"].ravel():
                row = item[0, 0] if getattr(item, "dtype", None) is not None else item
                ids = _strings_in(row["Id"])
                parents = _strings_in(row["ParentGroupId"])
                if ids:
                    groups.append(
                        {"id": ids[0], "parent_id": parents[0] if parents else None}
                    )

    store = mcos.read_store(payload)
    if store is not None:
        tree = _mlapp_mcos_tree(values, payload, store)
        if tree:
            return tree, groups, _mlapp_count(tree), "parsed"

    # Fallback: no object graph in this appModel.mat, so nest the design
    # records by the container each position fits.
    nodes: list[dict[str, Any]] = []
    for entry in payload.entries:
        if entry.kind != "struct" or not _MLAPP_COMPONENT_FIELDS <= set(entry.fields):
            continue
        record = entry.values
        if not (_strings_in(record["CodeName"]) and _strings_in(record["ComponentCode"])):
            continue
        nodes.append(_mlapp_record_node(record, ""))
    status = "parsed (design records only)" if nodes else "no design-time component records"
    return _mlapp_tree(nodes), groups, len(nodes), status


def parse_mlapp(path: str | Path) -> tuple[dict[str, Any], dict[str, bytes]]:
    """App Designer app -> component tree, classdef source and saved screenshot.

    The tree comes from the MCOS object graph in ``appdesigner/appModel.mat``
    (read through its workspace, not the generic MAT export): each component's
    children are its ``SerializableChildren`` property, and its design record is
    the dynamic property its dependency chain points at. The source comes from
    ``matlab/document.xml`` and the screenshot from
    ``metadata/appScreenshot.png``. Each is returned as its own artifact; the
    container's other packaging metadata is not kept.
    """
    path = Path(path)
    files: dict[str, bytes] = {}
    document: dict[str, Any] = {
        "schema": "ov.matlab.mlapp/3",
        "app": path.stem,
        "sources": {
            "code": "matlab/document.xml",
            "components": "appdesigner/appModel.mat",
            "screenshot": "metadata/appScreenshot.png",
        },
        "boundary": (
            "Design-time component tree and properties from appdesigner/appModel.mat; "
            "parents come from the SerializableChildren property of the serialized "
            "object graph; the GUI is not rebuilt or rendered."
        ),
    }
    if not zipfile.is_zipfile(path):
        document.update(
            {
                "component_status": "Not a ZIP/OPC container",
                "component_count": 0,
                "components": [],
                "groups": [],
                "screenshot": None,
            }
        )
        return document, files
    with zipfile.ZipFile(path) as archive:
        names = set(archive.namelist())
        if "matlab/document.xml" in names:
            code = "\n".join(
                block["content"]
                for block in _mlx_blocks(archive)[0]
                if block["type"] == "code"
            )
            if code:
                files["code.m"] = code.encode("utf-8")
        if "metadata/appScreenshot.png" in names:
            screenshot = archive.read("metadata/appScreenshot.png")
            files["screenshot.png"] = screenshot
            document["screenshot"] = {
                "file": f"{path.name}.png",
                "source": "metadata/appScreenshot.png",
                "bytes": len(screenshot),
            }
        if "appdesigner/appModel.mat" in names:
            try:
                from scipy.io import loadmat

                raw = read_xml_member(
                    archive, "appdesigner/appModel.mat", max_bytes=64 * 1024 * 1024
                )
                values = loadmat(io.BytesIO(raw), squeeze_me=False, struct_as_record=True)
                components, groups, count, status = _mlapp_design(values)
                code_row = values.get("code")
                class_name = ""
                if getattr(code_row, "dtype", None) is not None and "ClassName" in (
                    code_row.dtype.names or ()
                ):
                    class_name = (_strings_in(code_row["ClassName"]) or [""])[0]
            except Exception as exc:  # noqa: BLE001 - version dependent container
                components, groups, count, status, class_name = (
                    [],
                    [],
                    0,
                    f"unreadable: {type(exc).__name__}",
                    "",
                )
            document.update(
                {
                    "class_name": class_name or path.stem,
                    "component_status": status,
                    "component_count": count,
                    "components": components,
                    "groups": groups,
                }
            )
            files["components.json"] = (
                json.dumps(document, ensure_ascii=False, indent=2) + "\n"
            ).encode("utf-8")
        else:
            document.update(
                {
                    "component_status": "appdesigner/appModel.mat not present",
                    "component_count": 0,
                    "components": [],
                    "groups": [],
                }
            )
    return document, files


def protected_metadata(path: str | Path, kind: str) -> dict[str, Any]:
    path = Path(path)
    raw = path.read_bytes()
    metadata: dict[str, Any] = {
        "schema": "ov.matlab.protected/1",
        "file": path.name,
        "format": kind,
        "bytes": len(raw),
        "sha256": hashlib.sha256(raw).hexdigest(),
        "header_hex": raw[:32].hex(),
        "parse_status": "opaque",
        "original_preserved": True,
        "boundary": "Original bytes are kept; no decompilation or source recovery is attempted.",
    }
    if raw.startswith(b"PK") and zipfile.is_zipfile(path):
        metadata["container"] = "zip"
        try:
            with zipfile.ZipFile(path) as archive:
                metadata["members"] = [
                    {"name": info.filename, "bytes": info.file_size}
                    for info in sorted(archive.infolist(), key=lambda item: item.filename)
                    if not info.is_dir()
                ]
        except (zipfile.BadZipFile, OSError):
            metadata["members"] = []
    header = raw[:16].decode("latin-1", errors="replace")
    version = next(
        (part for part in ("v01.00", "v00.00", "R20", "R201") if part in header),
        "",
    )
    if version:
        metadata["version_hint"] = version
    if raw[:4] == b"v01." or raw[:1] == b"v":
        metadata["version_hint"] = raw[:8].decode("latin-1", errors="replace")
    return metadata


_NUMBER = re.compile(
    r"[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?|[-+]?(?:NaN|Inf|nan|inf)"
)
_SLDD_PROPERTY_MAP = {
    "Name": "name",
    "Class": "class",
    "DataType": "dtype",
    "DataType_internal": "dtype",
    "Dimensions": "dimensions",
    "Complexity": "complexity",
    "Min": "min",
    "Min_internal": "min",
    "Max": "max",
    "Max_internal": "max",
    "DocUnits": "unit",
    "Units": "unit",
    "Unit": "unit",
    "Argument": "argument",
    "Description": "description",
    "Condition": "condition",
    "SampleTime": "sample_time",
    "DimensionsMode": "dimensions_mode",
    "SamplingMode": "sampling_mode",
    "DataScope": "data_scope",
    "HeaderFile": "header_file",
    "Alignment": "alignment",
    "PreserveElementDimensions": "preserve_element_dimensions",
    "InitialValue": "initial_value",
    "DefaultValue": "default_value",
    "StorageType": "storage_type",
    "AddClassNameToEnumNames": "add_class_name_to_enum_names",
}


def _snake(name: str) -> str:
    text = re.sub(r"(?<=[a-z0-9])([A-Z])", r"_\1", name)
    text = re.sub(r"[^0-9A-Za-z_]+", "_", text)
    return text.strip("_").lower() or "field"


def _array_stem(name: str) -> str:
    return re.sub(r"[^\w.-]+", "_", name, flags=re.UNICODE).strip("._") or "entry"


def _dimension_list(value: Any) -> Any:
    """Normalize SLDD dimensions to a compact list of integers."""
    if isinstance(value, list):
        try:
            return [int(item) for item in value]
        except (TypeError, ValueError):
            return None
    if isinstance(value, (int, float)):
        return [int(value)]
    if isinstance(value, dict):
        # ``Dimensions`` carries the real shape in value; ``Elements_internal``
        # uses the dimension attribute only as a container shape.
        raw = value.get("value") if value.get("value") not in (None, "") else value.get("dimension")
        value = raw
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        parts = [part for part in re.split(r"[*,\s]+", text) if part]
        try:
            return [int(float(part)) for part in parts]
        except ValueError:
            return None
    return None


def _number_tokens(text: str) -> list[str] | None:
    parts = [part for part in re.split(r"[\s,;]+", text.strip()) if part]
    if not parts or any(_NUMBER.fullmatch(part) is None for part in parts):
        return None
    return parts


def _array_payload(raw: Any, dimensions: Any, dtype: str = "") -> list[str] | None:
    """Numeric tokens when one value is an array that belongs in its own .npy.

    Only a 1x1 value stays inline in the JSONL index; every other array is
    externalized, whatever its size, so the JSONL line never carries numbers.
    """
    if isinstance(raw, list):
        if not raw or not all(isinstance(item, (int, float)) for item in raw):
            return None
        tokens = [repr(item) for item in raw]
    elif isinstance(raw, str):
        tokens = _number_tokens(raw)
    else:
        return None
    if not tokens or not dimensions:
        return None
    product = 1
    for dimension in dimensions:
        product *= dimension
    if product != len(tokens):
        return None
    if product == 1:
        return None
    return tokens


def _npy_bytes(tokens: list[str], dimensions: list[int]) -> bytes:
    """Serialize numeric tokens as a Fortran-order float64 .npy file.

    Values are stored column-major, the order MATLAB keeps them in, so the file
    reads back as the exact original array. The writer is pure Python: a
    dictionary keeps its numbers readable without numpy being installed.
    """
    shape = tuple(int(part) for part in dimensions)
    header = (
        "{'descr': '<f8', 'fortran_order': True, 'shape': %s, }"
        % (shape,)
    )
    padding = 16 - (10 + len(header) + 1) % 16
    header = header + " " * padding + "\n"
    body = b"".join(struct.pack("<d", _token_float(token)) for token in tokens)
    return b"\x93NUMPY\x01\x00" + struct.pack("<H", len(header)) + header.encode("latin-1") + body


def _token_float(token: str) -> float:
    text = token.strip()
    if text.lower() in {"nan", "+nan", "-nan"}:
        return float("nan")
    return float(text)


class _SlddArrayWriter:
    """Collects the .npy files referenced by the entry rows of one dictionary."""

    def __init__(self, source_suffix: str = "") -> None:
        self.files: dict[str, bytes] = {}
        self.pointers: dict[str, dict[str, Any]] = {}
        self.source_suffix = source_suffix

    def add(self, stem: str, tokens: list[str], dimensions: list[int]) -> str:
        suffix = f".{self.source_suffix}" if self.source_suffix else ""
        name = f"{_array_stem(stem)}{suffix}.npy"
        base = name[: -len(".npy")]
        counter = 1
        while name in self.files:
            counter += 1
            name = f"{base}_{counter}.npy"
        self.files[name] = _npy_bytes(tokens, dimensions)
        self.pointers[name] = {"format": "npy", "dtype": "double"}
        return name

    def pointer(self, name: str) -> dict[str, Any]:
        return dict(self.pointers.get(name, {}))


def _unwrap(value: Any) -> Any:
    if isinstance(value, dict) and "value" in value and set(value) <= {
        "dimension",
        "class",
        "value",
        "data",
    }:
        return value["value"]
    return value


def _clean(value: Any) -> Any:
    value = _unwrap(value)
    if isinstance(value, str):
        return value if value.strip() else None
    return value


def _inline_value(value: Any) -> Any:
    """Inline value for scalars and small one-dimensional arrays."""
    value = _unwrap(value)
    if isinstance(value, str):
        tokens = _number_tokens(value)
        if tokens and len(tokens) > 1:
            return [float(token) for token in tokens]
        return value.strip() or None
    return value


def _rewrite_arrays(
    node: Any, collector: _SlddArrayWriter, path: str, root: bool = False
) -> Any:
    """Replace every numeric array inside a value tree with a .npy pointer.

    ``root`` marks the entry's own value object, whose ``Value`` property names
    the data file after the entry instead of after ``<entry>.Value``.
    """
    if isinstance(node, dict):
        dimensions = node.get("dimension")
        if dimensions is not None and "value" in node and not isinstance(node["value"], dict):
            dims = _dimension_list(dimensions)
            tokens = _array_payload(node["value"], dims, str(node.get("class") or ""))
            if tokens is not None and dims is not None:
                pointer = {key: item for key, item in node.items() if key != "value"}
                pointer["data"] = collector.add(path or "value", tokens, dims)
                pointer.update(collector.pointer(pointer["data"]))
                return pointer
        return {
            key: (
                item
                # ``class`` is a tag and ``Dimensions`` describes the entry's
                # shape (``value`` there is the dimension list, not the array),
                # so neither is data that belongs in a file.
                if key in {"class", "Dimensions"}
                else _rewrite_arrays(
                    item,
                    collector,
                    path if root and key == "Value" else (f"{path}.{key}" if path else key),
                )
            )
            for key, item in node.items()
        }
    if isinstance(node, list):
        return [
            _rewrite_arrays(item, collector, f"{path}[{index}]" if path else f"[{index}]")
            for index, item in enumerate(node)
        ]
    return node


def _property_row(properties: dict[str, Any], skip: set[str]) -> dict[str, Any]:
    """Flatten one SLDD object's properties, keeping every field it carries."""
    row: dict[str, Any] = {}
    for name, prop in properties.items():
        if name in skip:
            continue
        key = _SLDD_PROPERTY_MAP.get(name) or _snake(name)
        if key in row:
            continue
        if name == "Dimensions":
            row[key] = _dimension_list(prop)
            continue
        if name in ("Elements_internal", "Elements"):
            row["elements"] = _bus_element_rows(prop)
            continue
        if name == "Components":
            components = _container_items(prop)
            if components:
                row["components"] = [
                    item.get("class", "") for item in components if item.get("class")
                ]
            continue
        if name == "Enumerals":
            enumerals = _container_items(prop)
            if enumerals:
                row["enumerals"] = [
                    {
                        "name": _clean(item.get("Name")),
                        "value": _clean(item.get("Value")),
                        "description": _clean(item.get("Description")),
                    }
                    for item in enumerals
                ]
            continue
        if name == "CoderInfo":
            if isinstance(prop, dict):
                storage = _clean(prop.get("StorageClass"))
                if storage:
                    row["storage"] = storage
                row["coder_info"] = {
                    _snake(item): _clean(value)
                    for item, value in prop.items()
                    if item not in {"class", "dimension"}
                }
            continue
        row[key] = _clean(prop)
    return row


def _bus_element_rows(value: Any) -> list[dict[str, Any]]:
    if isinstance(value, dict):
        raw = value.get("Elements_internal") or value.get("Elements") or value
    else:
        raw = value
    elements = []
    for item in _container_items(raw):
        row = {
            "name": item.get("Name", ""),
            "class": item.get("class", ""),
        }
        row.update(
            _property_row(
                item,
                {
                    "Name",
                    "class",
                    "dimension",
                    "Elements_internal",
                    "Elements",
                    "Components",
                    "CoderInfo",
                },
            )
        )
        elements.append(row)
    return elements


def _container_items(value: Any) -> list[dict[str, Any]]:
    value = _unwrap(value)
    if isinstance(value, dict):
        value = value.get("items", value)
    if isinstance(value, dict):
        value = [value]
    if isinstance(value, list):
        return [item for item in value if isinstance(item, dict)]
    return []


def sldd_entry_documents(
    tree: dict[str, Any],
    source_suffix: str = "",
) -> tuple[list[dict[str, Any]], dict[str, bytes]]:
    """One row per dictionary entry, plus the .npy files its arrays need.

    ``source_suffix`` stamps the array files (``value.sldd.npy``) so their origin
    stays visible next to the dictionary's own page.
    """
    collector = _SlddArrayWriter(source_suffix)
    rows: list[dict[str, Any]] = []
    for index, entry in enumerate(tree.get("entries", []), 1):
        stem = f"{index:04d}_{_array_stem(entry.get('name', ''))}"
        row: dict[str, Any] = {
            "name": entry.get("name", ""),
            "class": "",
            "status": None,
            "complexity": None,
            "min": None,
            "max": None,
            "dtype": None,
            "dimensions": None,
            "unit": None,
            "argument": None,
            "storage": None,
            "data_source": None,
            "description": None,
            "last_modified": entry.get("last_modified") or None,
            "last_modified_by": entry.get("last_modified_by") or None,
            "uuid": entry.get("uuid") or None,
            "namespace": entry.get("namespace") or None,
            "is_derived": entry.get("derived"),
        }
        value = entry.get("value")
        if isinstance(value, dict) and isinstance(value.get("class"), str) and value[
            "class"
        ].startswith("Simulink"):
            row["class"] = value["class"]
            rewritten = _rewrite_arrays(value, collector, stem, root=True)
            row.update(
                _property_row(
                    rewritten,
                    {"Name", "class", "dimension", "Value", "Dimensions"},
                )
            )
            row["dimensions"] = _dimension_list(rewritten.get("Dimensions"))
            nested = rewritten.get("Value")
            if isinstance(nested, dict) and "data" in nested:
                row["data"] = nested["data"]
                row.update(collector.pointer(row["data"]))
                dimensions = _dimension_list(nested.get("dimension"))
                if dimensions is not None:
                    row["dimensions"] = dimensions
                if row["dtype"] is None:
                    row["dtype"] = _clean(nested.get("class")) or None
            elif "Value" in rewritten:
                row["value"] = _inline_value(nested)
        elif isinstance(value, dict):
            row["class"] = value["class"] if isinstance(value.get("class"), str) else ""
            row["value"] = _rewrite_arrays(value, collector, stem)
        else:
            dimensions = _dimension_list(entry.get("value_dimension")) or [1, 1]
            dtype = entry.get("value_class") or ""
            tokens = _array_payload(value, dimensions, dtype) if isinstance(value, str) else None
            row["dimensions"] = dimensions
            if dtype:
                row["dtype"] = dtype
            if tokens is not None:
                row["data"] = collector.add(stem, tokens, dimensions)
                row.update(collector.pointer(row["data"]))
            elif value is not None:
                row["value"] = _inline_value(value)
        rows.append(row)
    return rows, collector.files


def sldd_entry_rows(tree: dict[str, Any]) -> list[dict[str, Any]]:
    """Flatten dictionary entries into the plan's one-object-per-line shape."""
    return sldd_entry_documents(tree)[0]


def requirement_rows(payload: dict[str, Any]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Map requirement/link nodes to the plan's JSONL fields."""
    requirements = []
    for item in payload.get("requirements", []):
        if "id" in item and "title" in item:
            requirements.append(item)
            continue
        attributes = item.get("attributes", {})
        text = str(item.get("text", ""))
        title = (
            attributes.get("title")
            or attributes.get("name")
            or attributes.get("summary")
            or (text.splitlines()[0][:300] if text else "")
        )
        requirements.append(
            {
                "id": item.get("id") or attributes.get("id") or attributes.get("ID"),
                "title": title,
                "description": text,
                "status": attributes.get("status"),
                "parent": attributes.get("parent") or attributes.get("parentId"),
            }
        )
    links = []
    for item in payload.get("links", []):
        if "requirement" in item:
            links.append(item)
            continue
        attributes = item.get("attributes", {})
        links.append(
            {
                "requirement": attributes.get("requirement")
                or attributes.get("source")
                or attributes.get("id"),
                "element": attributes.get("element")
                or attributes.get("target")
                or attributes.get("sid"),
                "block": attributes.get("block") or attributes.get("blockPath"),
                "type": attributes.get("type") or item.get("tag"),
                "description": item.get("text", ""),
            }
        )
    return requirements, links
