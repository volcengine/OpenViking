#!/usr/bin/env python3
"""Extract source outlines with paths and inclusive line ranges, or README fallback."""
from __future__ import annotations

import argparse
import ast
import fnmatch
import json
import os
from pathlib import Path
import sys
import tempfile

from outline_common import digest, digest_file, empty_output, write_json, write_rows

EXTENSIONS = {
    ".py": "python", ".pyi": "python", ".go": "go", ".js": "javascript", ".jsx": "javascript",
    ".mjs": "javascript", ".cjs": "javascript", ".ts": "typescript", ".tsx": "tsx",
    ".java": "java", ".rs": "rust", ".cc": "cpp",
    ".cpp": "cpp", ".cxx": "cpp", ".hpp": "cpp",
    ".c": "unsupported", ".rb": "unsupported", ".php": "unsupported", ".swift": "unsupported",
    ".kt": "unsupported", ".kts": "unsupported", ".cs": "unsupported",
    ".scala": "unsupported", ".vue": "unsupported", ".svelte": "unsupported",
    ".sh": "unsupported", ".sql": "unsupported", ".lua": "unsupported",
}
SKIP = {".git", ".venv", "venv", "node_modules", "__pycache__", ".mypy_cache", ".pytest_cache"}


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


def extract(repo, repo_id, output, *, revision=None, excludes=()):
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
            is_header = path.suffix.lower() == ".h"
            language = EXTENSIONS.get(path.suffix.lower())
            if is_header and language is None:
                language = "header-unknown"
            is_readme = name.lower() == "readme" or name.lower().startswith("readme.")
            if is_readme or language:
                raw = path.read_bytes()
                file_sha256 = digest(raw)
            else:
                file_sha256 = digest_file(path)
            snapshot_files.append((rel, file_sha256))
            if is_readme:
                readmes.append(dict(path=rel, sha256=file_sha256, start_line=1,
                                    end_line=len(raw.splitlines()), content=raw.decode("utf-8", errors="replace")))
            if language:
                record = dict(path=rel, language=language, sha256=file_sha256,
                              line_count=len(raw.splitlines()))
                if is_header:
                    record["language_detection"] = "unspecified"
                files.append(record)
    files.sort(key=lambda r: r["path"])
    snapshot_files.sort()
    snapshot = digest(dict(files=snapshot_files, paths=paths))
    revision = revision or "snapshot:" + snapshot
    symbols, gaps, versions = [], [], {"python": sys.version.split()[0]}
    for file in files:
        path, lang = file["path"], file["language"]
        data = (repo / path).read_bytes()
        if digest(data) != file["sha256"]:
            raise ValueError("Source changed during extraction: " + path)
        rows, mode, problem = None, None, ""
        if lang == "header-unknown":
            rows, mode = [], "header-unresolved"
            gaps.append(dict(path=path, reason="header-language-unspecified"))
            file["partial"] = True
        elif lang == "python":
            try:
                rows, mode = python_outline(data), "python-ast"
            except (SyntaxError, ValueError) as exc:
                problem = "python-ast-parse-failed: " + str(exc)
        else:
            problem = "declaration-extractor-unavailable"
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
    meta = dict(schema_version="repository-outline-v1", repo_id=repo_id, repo=str(repo),
                revision=revision, source_sha256=snapshot,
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
            "当前仅 Python 使用标准库 AST 提取函数和类声明；其他语言保留文件级证据并记入 gaps。"
            "提取结果不包含类型检查、跨文件调用目标求解或运行流程。"
            "gaps/excluded 单列未覆盖范围，Agent 仍需回读源码。"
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
    parser.add_argument("--revision", help="caller-provided source revision; "
                                           "defaults to snapshot:<content-sha256>")
    parser.add_argument("--exclude", action="append", default=[])
    args = parser.parse_args()
    try:
        meta = extract(args.repo, args.repo_id, args.out,
                       revision=args.revision, excludes=args.exclude)
        print(json.dumps(meta, ensure_ascii=False))
    except (OSError, ValueError, TypeError) as exc:
        parser.exit(2, f"extract_facts: {exc}\n")


if __name__ == "__main__":
    main()
