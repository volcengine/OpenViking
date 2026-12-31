"""Discover, validate, and mount live contexts using the installed ov CLI."""

import argparse
import json
import re
import subprocess
import sys
import unicodedata
from pathlib import Path
from urllib.parse import urlsplit

from jsonschema import validators


class Failure(Exception):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, allow_nan=False)


def load(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def save(path, value):
    Path(path).write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def ov(*args, missing_ok=False):
    result = subprocess.run(["ov", *args, "-o", "json"], capture_output=True, text=True)
    payload = None
    for text in (result.stdout, result.stderr):
        try:
            candidate = json.loads(text)
        except json.JSONDecodeError:
            continue
        if isinstance(candidate, dict) and "ok" in candidate:
            payload = candidate
            break
    if payload is None:
        raise Failure(f"ov {args[0]} returned an unexpected non-JSON response")
    if result.returncode or payload.get("ok") is not True:
        error = payload.get("error")
        code = error.get("code", "UNKNOWN") if isinstance(error, dict) else "UNKNOWN"
        if missing_ok and code == "NOT_FOUND":
            return None
        # Do not print raw server responses containing connection credentials.
        raise Failure(f"ov {' '.join(args[:2])} failed ({code})", code)
    return payload.get("result")


def directory(uri):
    parsed = urlsplit(uri)
    if (
        parsed.scheme != "viking"
        or not re.fullmatch(r"[a-z][a-z0-9_-]*", parsed.netloc)
        or parsed.query
        or parsed.fragment
        or any(char in uri for char in "\\%")
        or any(ord(char) < 32 for char in uri)
    ):
        raise Failure("Target must be an absolute Viking directory URI without URI escapes")
    parts = parsed.path.strip("/").split("/") if parsed.path.strip("/") else []
    if "//" in parsed.path or any(part in {".", "..", ""} for part in parts):
        raise Failure("Target contains an unsafe path component")
    if "tools" in parts:
        raise Failure("Target must not be an MCP tool-definition directory")
    return f"viking://{parsed.netloc}" + ("/" + "/".join(parts) if parts else "")


def discover(mcp, tools_root=None):
    args = ["mcps", "show", mcp]
    if tools_root:
        args += ["--uri", tools_root]
    data = ov(*args)
    if not isinstance(data, dict) or not isinstance(data.get("tools"), list):
        raise Failure("MCP catalog must contain a tools list")
    tools = []
    for item in data["tools"]:
        definition = item.get("tool") if isinstance(item, dict) else None
        if not isinstance(definition, dict) or not isinstance(item.get("uri"), str):
            raise Failure("MCP catalog contains an invalid tool entry")
        schema = definition.get("inputSchema")
        if not isinstance(schema, dict):
            raise Failure("Tool inputSchema must be a JSON object")
        tools.append(
            {
                "uri": item["uri"],
                "name": definition.get("name"),
                "description": definition.get("description", ""),
                "input_schema": schema,
                "annotations": definition.get("annotations", {}),
                "input_revision": item.get("input_revision", ""),
            }
        )
    if len({tool["uri"] for tool in tools}) != len(tools):
        raise Failure("MCP catalog contains duplicate tool URIs")
    root = data.get("root_uri")
    if not isinstance(root, str) or not root:
        raise Failure("MCP catalog must identify its tools root")
    return {"mcp": mcp, "tools_root": root, "tools": tools}


def local_refs(value):
    if isinstance(value, dict):
        for key, child in value.items():
            if key in {"$ref", "$dynamicRef"} and (
                not isinstance(child, str) or not child.startswith("#")
            ):
                raise Failure("External schema references are not supported")
            local_refs(child)
    elif isinstance(value, list):
        for child in value:
            local_refs(child)


def validate(node, tools):
    tool = tools.get(node.get("tool_uri"))
    if tool is None:
        raise Failure("Node references a tool outside the discovered MCP catalog")
    annotations = tool.get("annotations") or {}
    if not isinstance(annotations, dict):
        raise Failure("Invalid tool annotations")
    if annotations.get("readOnlyHint") is False or annotations.get("destructiveHint") is True:
        raise Failure(f"Tool is explicitly non-read-only or destructive: {tool['name']}")
    title = node.get("title")
    if not isinstance(title, str) or not title.strip() or len(title) > 256:
        raise Failure("Node title must contain 1–256 characters")
    description = node.get("description")
    if description is not None and not isinstance(description, str):
        raise Failure("Node description must be a string")
    timeout = node.get("timeout_seconds", 60)
    if type(timeout) is not int or timeout <= 0:
        raise Failure("timeout_seconds must be a positive integer")
    arguments = node.get("arguments")
    if not isinstance(arguments, dict):
        raise Failure("Node arguments must be a complete JSON object")
    canonical(arguments)
    schema = tool["input_schema"]
    local_refs(schema)
    validator = validators.validator_for(schema)
    validator.check_schema(schema)
    errors = list(validator(schema).iter_errors(arguments))
    if errors:
        locations = sorted(
            {".".join(map(str, error.absolute_path)) or "(root)" for error in errors}
        )
        raise Failure(f"Arguments do not match {tool['name']} schema at {', '.join(locations)}")


def prepare(catalog, plan, target):
    target = directory(target)
    tools = {tool["uri"]: tool for tool in catalog["tools"]}
    if not isinstance(plan, dict) or not isinstance(plan.get("nodes"), list):
        raise Failure("Plan must contain a nodes list")
    nodes, skipped, seen, names = [], list(plan.get("skipped", [])), set(), set()
    for draft in plan["nodes"]:
        if not isinstance(draft, dict):
            raise Failure("Each node must be an object")
        allowed = {"tool_uri", "title", "description", "arguments", "timeout_seconds"}
        if set(draft) - allowed:
            raise Failure("Draft node contains unsupported fields")
        validate(draft, tools)
        key = canonical([draft["tool_uri"], draft["arguments"]])
        if key in seen:
            skipped.append({"request": draft["title"], "reason": "Equivalent tool and arguments"})
            continue
        seen.add(key)
        title = unicodedata.normalize("NFC", draft["title"]).strip()
        name = re.sub(r"[^\w.-]+", "-", title).strip(".-")
        name = name.encode("utf-8")[:240].decode("utf-8", errors="ignore").rstrip(".-")
        if not name:
            raise Failure("Title must contain readable filename characters")
        filename, number = name, 2
        while filename in names:
            filename = f"{name}-{number}"
            number += 1
        names.add(filename)
        nodes.append(
            {
                "tool_uri": draft["tool_uri"],
                "node_uri": f"{target}/{filename}.md",
                "title": title,
                "description": draft.get("description"),
                "arguments": draft["arguments"],
                "timeout_seconds": draft.get("timeout_seconds", 60),
                "input_revision": tools[draft["tool_uri"]]["input_revision"],
            }
        )
    return {
        "mcp": catalog["mcp"],
        "tools_root": catalog["tools_root"],
        "target": target,
        "nodes": nodes,
        "skipped": skipped,
    }


def ensure_directory(target):
    parsed = urlsplit(target)
    current = f"viking://{parsed.netloc}"
    root = ov("stat", current)
    if not isinstance(root, dict) or root.get("isDir") is not True:
        raise Failure("Target namespace is not an accessible directory")
    for part in parsed.path.strip("/").split("/") if parsed.path.strip("/") else []:
        current += "/" + part
        metadata = ov("stat", current, missing_ok=True)
        if metadata is None:
            try:
                ov("mkdir", current)
            except Failure as error:
                if error.code not in {"CONFLICT", "ALREADY_EXISTS"}:
                    raise
                metadata = ov("stat", current, missing_ok=True)
                if not isinstance(metadata, dict) or metadata.get("isDir") is not True:
                    raise
            metadata = ov("stat", current)
        if not isinstance(metadata, dict) or metadata.get("isDir") is not True:
            raise Failure(f"File blocks target directory: {current}")


def existing_mounts(mcp, target):
    existing = {}
    offset = 0
    while offset is not None:
        page = ov("mcps", "mounts", "--mcp", mcp, "--uri", target, "--offset", str(offset))
        if not isinstance(page, dict) or not isinstance(page.get("mounts"), list):
            raise Failure("Mount listing must contain a mounts list")
        existing.update((item["node_uri"], item) for item in page["mounts"])
        offset = page.get("next_offset")
    return existing


def publish(manifest, dry_run, replace_existing):
    target = directory(manifest["target"])
    catalog = discover(manifest["mcp"], manifest["tools_root"])
    tools = {tool["uri"]: tool for tool in catalog["tools"]}
    existing = existing_mounts(manifest["mcp"], target)
    ready, unchanged, paths = [], [], set()
    for node in manifest["nodes"]:
        validate(node, tools)
        uri = node["node_uri"]
        if (
            directory(uri) != uri
            or not uri.startswith(target + "/")
            or "/" in uri[len(target) + 1 :]
        ):
            raise Failure("Node must be a direct child of the supplied target directory")
        if not uri.endswith(".md") or uri in paths:
            raise Failure("Node paths must be unique Markdown URIs")
        paths.add(uri)
        metadata = ov("stat", uri, missing_ok=True)
        if metadata is not None and not isinstance(metadata, dict):
            raise Failure("Node stat must return an object")
        old = existing.get(uri)
        fields = ("tool_uri", "arguments", "title", "description", "timeout_seconds")
        same = old is not None and all(old.get(key) == node.get(key) for key in fields)
        if metadata is not None:
            if metadata.get("isDir") is True:
                raise Failure(f"Directory blocks node file: {uri}")
            if same and old.get("status") == "VALID":
                unchanged.append(uri)
                continue
            if not same and not replace_existing:
                raise Failure(f"Existing different file requires explicit replacement: {uri}")
        ready.append(node)
    report = {"dry_run": dry_run, "target": target, "planned": len(ready), "unchanged": unchanged}
    if dry_run:
        report["node_uris"] = [node["node_uri"] for node in ready]
        return report
    submitted, failed = [], []
    if ready:
        ensure_directory(target)
    for node in ready:
        args = [
            "mcps",
            "mount",
            node["tool_uri"],
            node["node_uri"],
            "--title",
            node["title"],
            "--args",
            canonical(node["arguments"]),
            "--timeout-seconds",
            str(node["timeout_seconds"]),
        ]
        if node["description"] is not None:
            args += ["--description", node["description"]]
        try:
            ov(*args)
            submitted.append(node["node_uri"])
        except Failure as error:
            failed.append({"node_uri": node["node_uri"], "error": str(error)})
    report.update(submitted=submitted, failed=failed)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    discovery = commands.add_parser("discover")
    discovery.add_argument("--mcp", required=True)
    discovery.add_argument("--tools-root")
    discovery.add_argument("--output", required=True)
    preparation = commands.add_parser("prepare")
    preparation.add_argument("--catalog", required=True)
    preparation.add_argument("--plan", required=True)
    preparation.add_argument("--target", required=True)
    preparation.add_argument("--output", required=True)
    publication = commands.add_parser("publish")
    publication.add_argument("--manifest", required=True)
    publication.add_argument("--dry-run", action="store_true")
    publication.add_argument("--replace-existing", action="store_true")
    args = parser.parse_args()
    if args.command == "discover":
        catalog = discover(args.mcp, args.tools_root)
        save(args.output, catalog)
        print(canonical({"catalog": args.output, "tools": len(catalog["tools"])}))
    elif args.command == "prepare":
        manifest = prepare(load(args.catalog), load(args.plan), args.target)
        save(args.output, manifest)
        print(
            canonical(
                {
                    "manifest": args.output,
                    "nodes": len(manifest["nodes"]),
                    "skipped": len(manifest["skipped"]),
                }
            )
        )
    else:
        report = publish(load(args.manifest), args.dry_run, args.replace_existing)
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 1 if report.get("failed") else 0
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        # Keep malformed input and operational failures separate from successful reports.
        message = str(error) if isinstance(error, Failure) else "Check input files and schema"
        print(f"{type(error).__name__}: {message}", file=sys.stderr)
        sys.exit(1)
