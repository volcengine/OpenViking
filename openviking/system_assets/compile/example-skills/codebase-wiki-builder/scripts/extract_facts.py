#!/usr/bin/env python3
"""Extract source outlines with paths and inclusive line ranges, or README fallback."""
from __future__ import annotations

import argparse
import ast
import fnmatch
import importlib
import importlib.metadata
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from outline_common import digest, digest_file, empty_output, write_json, write_rows

EXTENSIONS = {
    ".py": "python", ".pyi": "python", ".go": "go", ".js": "javascript", ".jsx": "javascript",
    ".mjs": "javascript", ".cjs": "javascript", ".ts": "typescript", ".tsx": "tsx",
    ".java": "java", ".rs": "rust", ".c": "c", ".h": "c", ".cc": "cpp",
    ".cpp": "cpp", ".cxx": "cpp", ".hpp": "cpp",
    ".rb": "unsupported", ".php": "unsupported", ".swift": "unsupported",
    ".kt": "unsupported", ".kts": "unsupported", ".cs": "unsupported",
    ".scala": "unsupported", ".vue": "unsupported", ".svelte": "unsupported",
    ".sh": "unsupported", ".sql": "unsupported", ".lua": "unsupported",
}
SKIP = {".git", ".venv", "venv", "node_modules", "__pycache__", ".mypy_cache", ".pytest_cache"}
NODE_KINDS = {
    "python": {"class_definition": "class", "function_definition": "function"},
    "go": {"function_declaration": "function", "method_declaration": "method",
           "type_spec": "type", "type_alias": "type"},
    "javascript": {"function_declaration": "function", "generator_function_declaration": "function",
                   "class_declaration": "class", "method_definition": "method"},
    "typescript": {"function_declaration": "function", "class_declaration": "class",
                   "method_definition": "method", "interface_declaration": "interface",
                   "type_alias_declaration": "type", "enum_declaration": "enum"},
    "java": {"class_declaration": "class", "interface_declaration": "interface",
             "record_declaration": "class", "enum_declaration": "enum",
             "method_declaration": "method", "constructor_declaration": "constructor"},
    "rust": {"function_item": "function", "struct_item": "class", "enum_item": "enum",
             "trait_item": "interface", "type_item": "type"},
    "c": {"function_definition": "function", "struct_specifier": "class",
          "enum_specifier": "enum", "type_definition": "type"},
    "cpp": {"function_definition": "function", "class_specifier": "class",
            "struct_specifier": "class", "enum_specifier": "enum"},
}
NODE_KINDS["tsx"] = NODE_KINDS["typescript"]
CPP_HEADER_CANDIDATES = re.compile(
    r"::|\b(?:class|namespace|template|typename|virtual|public|private|protected|friend|operator)\b")
C_LIKE_COMMENTS_AND_LITERALS = re.compile(
    r"/\*.*?\*/|//[^\n]*|\"(?:\\.|[^\"\\])*\"|'(?:\\.|[^'\\])*'", re.DOTALL)
CPP_HEADER_AST_EVIDENCE = {
    "class_specifier", "namespace_definition", "template_declaration", "access_specifier",
    "qualified_identifier", "operator_name", "destructor_name", "lambda_expression",
}


def might_contain_cpp_constructs(data):
    # This only avoids a second parse for obviously C-like headers; it never selects C++ alone.
    text = data.decode("utf-8-sig", errors="replace")
    code = C_LIKE_COMMENTS_AND_LITERALS.sub(" ", text)
    return bool(CPP_HEADER_CANDIDATES.search(code))


def has_cpp_header_ast_evidence(data):
    try:
        ts = importlib.import_module("tree_sitter")
        grammar = importlib.import_module("tree_sitter_cpp")
        parser = ts.Parser(ts.Language(grammar.language()))
        root = parser.parse(data).root_node
    except (ImportError, AttributeError, ValueError):
        return False
    stack = [root]
    while stack:
        node = stack.pop()
        if node.type == "ERROR" or node.is_missing:
            continue
        if node.type in CPP_HEADER_AST_EVIDENCE and not node.has_error:
            return True
        stack.extend(node.named_children)
    return False


def python_outline(data):
    tree = ast.parse(data)
    result = []

    def visit(node, parents=()):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            name = ".".join((*parents, node.name))
            start = min([node.lineno] + [d.lineno for d in node.decorator_list])
            result.append(dict(name=name, kind="class" if isinstance(node, ast.ClassDef) else "function",
                               start_line=start, end_line=node.end_lineno))
            parents = (*parents, node.name)
        for child in ast.iter_child_nodes(node):
            visit(child, parents)
    visit(tree)
    return result


def tree_sitter_outline(data, language):
    ts = importlib.import_module("tree_sitter")
    package = "tree_sitter_" + ("typescript" if language == "tsx" else language)
    grammar = importlib.import_module(package)
    entry = "language_" + language if language in {"typescript", "tsx"} else "language"
    parser = ts.Parser(ts.Language(getattr(grammar, entry)()))
    # Require UTF-8 for this frontend; don't invent evidence over decoded replacement characters.
    data.decode("utf-8-sig")
    tree = parser.parse(data)
    result = []
    stack = [(tree.root_node, ())]
    while stack:
        node, parents = stack.pop()
        if node.type == "ERROR" or node.is_missing:
            continue
        kind = NODE_KINDS[language].get(node.type)
        name_node = node.child_by_field_name("name")
        if node.type == "variable_declarator":
            value = node.child_by_field_name("value")
            if value is not None and value.type in {"arrow_function", "function_expression", "generator_function"}:
                kind = "function"
        if language in {"c", "cpp"} and node.type in {"declaration", "field_declaration"}:
            declarator = node.child_by_field_name("declarator")
            if declarator is not None and declarator.type == "function_declarator":
                kind = ("method" if language == "cpp" and node.type == "field_declaration"
                        else "function")
        if kind and name_node is None and language in {"c", "cpp"}:
            name_node = node.child_by_field_name("declarator")
            while name_node is not None and name_node.child_by_field_name("declarator") is not None:
                name_node = name_node.child_by_field_name("declarator")
        if kind and name_node is not None and not node.has_error:
            name = data[name_node.start_byte:name_node.end_byte].decode("utf-8")
            if language == "go" and kind == "method":
                receiver = node.child_by_field_name("receiver")
                declarations = receiver.named_children if receiver is not None else []
                receiver_type = declarations[0].child_by_field_name("type") if declarations else None
                # Preserve receiver-qualified method names for value, pointer and generic receivers.
                while receiver_type is not None and receiver_type.type in {"pointer_type", "generic_type"}:
                    if receiver_type.type == "generic_type":
                        receiver_type = receiver_type.child_by_field_name("type")
                    else:
                        children = receiver_type.named_children
                        receiver_type = children[0] if children else None
                if receiver_type is not None and receiver_type.type == "type_identifier":
                    name = data[receiver_type.start_byte:receiver_type.end_byte].decode("utf-8") + "." + name
            scope_name = ".".join((*parents, name))
            boundary = node.parent if node.parent and node.parent.type == "decorated_definition" else node
            start = boundary.start_point.row + 1
            end = boundary.end_point.row + (1 if boundary.end_point.column else 0)
            result.append(dict(name=scope_name, kind=kind, start_line=start, end_line=max(start, end)))
            parents = (*parents, name)
        stack.extend((child, parents) for child in reversed(node.named_children))
    versions = {p: importlib.metadata.version(p.replace("_", "-"))
                for p in ("tree_sitter", package)}
    return result, tree.root_node.has_error, versions


def extract(repo, repo_id, output, *, engine="auto", revision=None, excludes=()):
    repo = Path(repo).resolve()
    if not repo.is_dir():
        raise ValueError("Repository directory does not exist")
    output = empty_output(output, repo)
    files, paths, readmes, skipped, snapshot_files = [], [], [], [], []
    for directory, dirs, names in os.walk(repo, followlinks=False):
        for name in sorted(list(dirs)):
            path = Path(directory, name)
            rel = path.relative_to(repo).as_posix()
            if path.is_symlink() or name in SKIP or any(fnmatch.fnmatchcase(rel, p) for p in excludes):
                dirs.remove(name)
                skipped.append(dict(path=rel, reason="symlink-or-excluded-directory"))
            else:
                paths.append(dict(path=rel, kind="directory"))
        dirs.sort()
        for name in sorted(names):
            path = Path(directory, name)
            rel = path.relative_to(repo).as_posix()
            if path.is_symlink() or any(fnmatch.fnmatchcase(rel, p) for p in excludes):
                skipped.append(dict(path=rel, reason="symlink-or-excluded-file"))
                continue
            paths.append(dict(path=rel, kind="file"))
            language = EXTENSIONS.get(path.suffix.lower())
            is_readme = name.lower() == "readme" or name.lower().startswith("readme.")
            if is_readme or language:
                raw = path.read_bytes()
                file_sha256 = digest(raw)
            else:
                file_sha256 = digest_file(path)
            detected_cpp_header = (engine != "native" and path.suffix.lower() == ".h"
                                   and language == "c" and might_contain_cpp_constructs(raw)
                                   and has_cpp_header_ast_evidence(raw))
            if detected_cpp_header:
                language = "cpp"
            snapshot_files.append((rel, file_sha256))
            if is_readme:
                readmes.append(dict(path=rel, sha256=file_sha256, start_line=1,
                                    end_line=len(raw.splitlines()), content=raw.decode("utf-8", errors="replace")))
            if language:
                record = dict(path=rel, language=language, sha256=file_sha256,
                              line_count=len(raw.splitlines()))
                if detected_cpp_header:
                    record["language_detection"] = "cpp-constructs"
                files.append(record)
    files.sort(key=lambda r: r["path"])
    snapshot_files.sort()
    snapshot = digest(dict(files=snapshot_files, paths=paths))
    detected_revision, dirty, git_state = None, None, "unknown"
    if shutil.which("git"):
        git_env = {**os.environ, "GIT_OPTIONAL_LOCKS": "0", "LC_ALL": "C"}
        git = subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"],
                             capture_output=True, text=True, env=git_env)
        if git.returncode == 0:
            detected_revision = git.stdout.strip()
            status = subprocess.run(["git", "-C", str(repo), "status", "--porcelain"],
                                    capture_output=True, text=True, env=git_env)
            if status.returncode == 0:
                dirty = bool(status.stdout)
                git_state = "dirty" if dirty else "clean"
        elif ("not a git repository" in git.stderr.lower()
               and "or any of the parent directories" in git.stderr.lower()):
            git_state = "not-git"
        # Other failures (unsafe.directory, invalid GIT_DIR, unborn HEAD) remain unknown.
    if revision and detected_revision and revision != detected_revision:
        raise ValueError("--revision must equal checkout HEAD; historical sources require a separate checkout")
    revision = revision or detected_revision or "snapshot:" + snapshot
    symbols, gaps, versions = [], [], {"python": sys.version.split()[0]}
    for file in files:
        path, lang = file["path"], file["language"]
        data = (repo / path).read_bytes()
        if digest(data) != file["sha256"]:
            raise ValueError("Source changed during extraction: " + path)
        rows, mode, problem = None, None, ""
        if engine != "tree-sitter":
            if lang == "python":
                try:
                    rows, mode = python_outline(data), "python-ast"
                except (SyntaxError, ValueError) as exc:
                    problem = "native-parse-failed: " + str(exc)
            else:
                problem = "native-adapter-unavailable"
        if rows is None and engine != "native" and lang in NODE_KINDS:
            try:
                rows, errors, installed = tree_sitter_outline(data, lang)
                mode, versions = "tree-sitter", {**versions, **installed}
                file["fallback_reason"] = problem or "explicit-tree-sitter"
                if errors:
                    gaps.append(dict(path=path, reason="tree-sitter-error-nodes"))
                    file["partial"] = True
            except (ImportError, AttributeError, ValueError, UnicodeError) as exc:
                problem += "; tree-sitter-unavailable-or-invalid: " + str(exc)
        if rows is None:
            rows, mode = [], "unparsed"
            gaps.append(dict(path=path, reason=problem or "unsupported-language"))
            file["partial"] = True
        file["extractor"] = mode
        for row in rows:
            start, end = row["start_line"], row["end_line"]
            if not 1 <= start <= end <= file["line_count"]:
                raise ValueError(f"Invalid source range in {path}: {start}-{end}")
            sid = "outline:" + digest([repo_id, revision, path, row["kind"], row["name"], start])[:24]
            symbols.append(dict(row, symbol_id=sid, path=path, line_count=end-start+1,
                                language=lang, repo_id=repo_id, revision=revision,
                                source_sha256=file["sha256"], extractor=mode, resolution="syntax"))
    for rel, file_sha256 in snapshot_files:
        if digest_file(repo / rel) != file_sha256:
            raise ValueError("Source changed before publication: " + rel)
    # Every file is a candidate too: top-level code and unsupported syntax stay visible.
    candidates = [dict(candidate_id="file:" + f["path"], kind="file", path=f["path"],
                       start_line=1 if f["line_count"] else 0, end_line=f["line_count"],
                       line_count=f["line_count"], extractor=f["extractor"]) for f in files]
    candidates.extend(dict(s, candidate_id=s["symbol_id"]) for s in symbols)
    if not files:
        candidates = [dict(candidate_id="doc:" + r["path"], kind="document", path=r["path"],
                           start_line=r["start_line"], end_line=r["end_line"],
                           line_count=r["end_line"]) for r in readmes]
    warnings = ["Declarations only; no type checking, resolved calls or runtime flow is claimed."]
    if git_state == "unknown":
        warnings.append("git-state-unavailable: repository or working tree state is unknown; "
                        "line-level history matching is disabled for this snapshot")
    meta = dict(schema_version="repository-outline-v1", repo_id=repo_id, repo=str(repo),
                revision=revision, git_head=detected_revision, git_state=git_state,
                working_tree_dirty=dirty, source_sha256=snapshot,
                status="partial" if gaps else "complete",
                analysis_mode="docs-only" if not files else "outline",
                counts=dict(files=len(files), symbols=len(symbols), readmes=len(readmes), gaps=len(gaps)),
                engines=sorted({f["extractor"] for f in files}), versions=versions,
                scope=dict(exclude=list(excludes), default_excluded_directories=sorted(SKIP)),
                warnings=warnings)
    with tempfile.TemporaryDirectory(prefix=".outline-", dir=output.parent) as stage_name:
        stage = Path(stage_name)
        for filename, records in (("files.jsonl", files), ("skeleton.jsonl", symbols),
                                  ("module-candidates.jsonl", candidates), ("directory-paths.jsonl", paths),
                                  ("readmes.jsonl", readmes), ("excluded.jsonl", skipped), ("gaps.jsonl", gaps)):
            write_rows(stage / filename, records)
        write_json(stage / "meta.json", meta)
        (stage / "README.md").write_text(
            "# 代码骨架\n\n先读 meta.json。skeleton.jsonl 的 path 相对源码根目录；start_line/end_line "
            "为从 1 开始的闭区间，line_count=end_line-start_line+1，包含空行及注释。\n\n"
            "原生前端和 Tree-sitter 均仅提取声明；未进行类型检查或调用目标求解。"
            "Tree-sitter 在类型与跨文件关系方面精度明显下降。gaps/excluded 单列未覆盖范围。"
            "module-candidates 为语义聚类输入，不是最终业务模块。\n\n"
            "无源码时使用 directory-paths/readmes；未识别后缀仍可从路径清单发现，"
            "docs-only 仅表示当前语言识别范围内未发现源码。\n", encoding="utf-8")
        if output.exists():
            output.rmdir()
        os.replace(stage, output)
    return meta


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, required=True)
    parser.add_argument("--repo-id", required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--revision")
    parser.add_argument("--engine", choices=("auto", "native", "tree-sitter"), default="auto")
    parser.add_argument("--exclude", action="append", default=[])
    args = parser.parse_args()
    try:
        meta = extract(args.repo, args.repo_id, args.out, engine=args.engine,
                       revision=args.revision, excludes=args.exclude)
        print(json.dumps(meta, ensure_ascii=False))
    except (OSError, ValueError, TypeError) as exc:
        parser.exit(2, f"extract_facts: {exc}\n")


if __name__ == "__main__":
    main()
