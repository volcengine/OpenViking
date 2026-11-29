# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Directory pre-scan validation module for OpenViking.

Implements phase-one of directory import (RFC #83): traverse directory tree,
classify files as processable / unsupported, validate format,
and report errors or warnings with optional strict mode.
"""

import fnmatch
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, List, Optional, Set, Union

from openviking.parse.gitignore import GitignoreMatcher
from openviking.parse.parsers.constants import IGNORE_DIRS
from openviking.parse.parsers.upload_utils import is_empty_file, is_text_file
from openviking.parse.registry import ParserRegistry, get_registry
from openviking_cli.exceptions import InvalidArgumentError, UnsupportedDirectoryFilesError
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)

# File classification labels
CLASS_PROCESSABLE = "processable"
CLASS_UNSUPPORTED = "unsupported"
CLASS_AGGREGATE = "aggregate"
CLASS_DUPLICATE = "duplicate"

# Reason recorded for MATLAB/Simulink build and cache artifacts that are skipped.
MATLAB_BUILD_REASON = "matlab build/cache"


@dataclass
class ClassifiedFile:
    """A single file with its classification, labels and relative path."""

    path: Path
    rel_path: str
    classification: str  # CLASS_PROCESSABLE | CLASS_UNSUPPORTED | CLASS_AGGREGATE | CLASS_DUPLICATE
    categories: List[str] = field(default_factory=list)
    tags: List[str] = field(default_factory=list)
    location: str = ""
    action: str = ""
    summary: str = ""
    redundant_of: str = ""
    duplicate_of: str = ""


@dataclass
class DirectoryScanResult:
    """Result of directory pre-scan: classified files and optional warnings."""

    root: Path
    processable: List[ClassifiedFile] = field(default_factory=list)
    unsupported: List[ClassifiedFile] = field(default_factory=list)
    skipped: List[str] = field(default_factory=list)  # reason -> count or paths for debugging
    skipped_details: List[dict] = field(default_factory=list)
    aggregated: List[ClassifiedFile] = field(default_factory=list)
    duplicates: List[ClassifiedFile] = field(default_factory=list)
    matlab_project: bool = False
    warnings: List[str] = field(default_factory=list)

    def all_processable_files(self) -> List[ClassifiedFile]:
        """Return processable files in order (for phase-two routing)."""
        return self.processable


def _should_skip_file(file_path: Path) -> tuple[bool, str]:
    """
    Return (True, reason) if the file should be skipped (not counted as supported/unsupported).

    Skip: dot files, symlinks, empty or whitespace-only files.
    """
    if file_path.name.startswith("."):
        return True, "dot file"
    if file_path.is_symlink():
        return True, "symlink"
    try:
        if is_empty_file(file_path):
            return True, "empty file"
    except OSError:
        return True, "os error"
    return False, ""


def _should_skip_directory(
    dir_path: Path,
    root: Path,
    ignore_dirs: Optional[Set[str]] = None,
) -> tuple[bool, str]:
    """
    Return (True, reason) if the directory should be skipped (not counted as supported/unsupported).

    Skip: dot directories, symlinks, IGNORE_DIRS, and any dir in ignore_dirs.
    ignore_dirs: directory names, or relative paths (relative to root).
                 - Name only (no path sep): skip any dir with that name.
                 - Relative path (e.g. "parse/", "./storage/vectordb", "openviking/parse"): skip when dir's path matches.
    """
    if dir_path.name.startswith("."):
        return True, "dot directory"
    if dir_path.is_symlink():
        return True, "symlink"
    if dir_path.name in IGNORE_DIRS:
        return True, "IGNORE_DIRS"
    if not ignore_dirs:
        return False, ""

    try:
        dir_rel = _normalize_rel_path(str(dir_path.relative_to(root)))
    except ValueError:
        dir_rel = _normalize_rel_path(str(dir_path))

    for entry in ignore_dirs:
        if not entry or not str(entry).strip():
            continue
        raw = str(entry).strip().replace("\\", "/")
        if not raw:
            continue

        # Relative path (contains '/'): match by path relative to root
        if "/" in raw:
            prefix = raw.rstrip("/").lstrip("./")
            if prefix and (dir_rel == prefix or dir_rel.startswith(prefix + "/")):
                return True, "ignore_dirs"
            continue

        # Single segment: match by directory name
        if dir_path.name == raw:
            return True, "ignore_dirs"

    return False, ""


def _matlab_build_ignore(root: Path):
    """MATLAB build/cache rules for a declared MATLAB import, else None."""
    from openviking.parse.parsers.matlab.ignore import matlab_ignore_for

    try:
        return matlab_ignore_for(root)
    except OSError:
        return None


def _parse_patterns(value: Optional[str]) -> List[str]:
    """Parse comma-separated include/exclude string into list of stripped patterns."""
    if not value or not value.strip():
        return []
    return [p.strip() for p in value.split(",") if p.strip()]


def _normalize_rel_path(rel_path: str) -> str:
    """Use forward slashes for consistent matching across platforms."""
    return rel_path.replace("\\", "/")


def _matches_include(path_name: str, patterns: List[str]) -> bool:
    """True if file is included: no patterns means include all; else match path name against any pattern."""
    if not patterns:
        return True
    return any(fnmatch.fnmatch(path_name, p) for p in patterns)


def _matches_exclude(rel_path_norm: str, path_name: str, patterns: List[str]) -> bool:
    """
    True if file is excluded.
    - Pattern ending with '/' is a path prefix (e.g. 'drafts/' excludes paths under drafts/).
    - Otherwise match path name as glob (e.g. '*.tmp').
    """
    if not patterns:
        return False
    for p in patterns:
        if p.endswith("/"):
            prefix = p.rstrip("/").replace("\\", "/")
            if rel_path_norm == prefix or rel_path_norm.startswith(prefix + "/"):
                return True
        else:
            if fnmatch.fnmatch(path_name, p):
                return True
    return False


def _classify_file(
    file_path: Path,
    registry: ParserRegistry,
    additional_can_process: Optional[Callable[[Path], bool]] = None,
) -> str:
    """
    Classify a single file as CLASS_PROCESSABLE or CLASS_UNSUPPORTED.

    Processable: ParserRegistry has a parser, an additional parser backend can
    handle the file, or is_text_file (code/config/docs).
    """
    # Normal classification logic
    if registry.get_parser_for_file(file_path) is not None:
        return CLASS_PROCESSABLE
    if additional_can_process and additional_can_process(file_path):
        return CLASS_PROCESSABLE
    if is_text_file(file_path):
        return CLASS_PROCESSABLE
    return CLASS_UNSUPPORTED


def _matlab_aggregated(file_path: Path, rel_path: str, labels: dict) -> ClassifiedFile:
    """Build the aggregation-table entry for one MATLAB project-state file."""
    return ClassifiedFile(
        path=file_path,
        rel_path=rel_path,
        classification=CLASS_AGGREGATE,
        categories=list(labels.get("categories", [])),
        tags=list(labels.get("tags", [])),
        location=str(labels.get("location", "")),
        action=str(labels.get("action", "")),
        summary=str(labels.get("summary", "")),
    )


def _matlab_redundancy(root: Path, processable: List[ClassifiedFile]) -> List[ClassifiedFile]:
    """Move generated exports and repeated package bytes out of *processable*.

    A ``.png``/``.html``/``.csv`` that a ``.fig``/script/``.mat`` in the same
    folder generates is redundant; a package (``.fmu`` and friends) that repeats
    another copy, or a model of the same name, is a duplicate. Both are recorded
    with the file that supersedes them. Screenshots that only look redundant stay
    in the import and carry the ``possible_redundant`` tag.
    """
    from openviking.parse.parsers.matlab.classification import (
        TAG_POSSIBLE_REDUNDANT,
        resolve_redundancy,
    )

    redundancy = resolve_redundancy(root, [item.rel_path for item in processable])
    kept: List[ClassifiedFile] = []
    removed: List[ClassifiedFile] = []
    for item in processable:
        source = redundancy.redundant.get(item.rel_path)
        keeper = redundancy.duplicates.get(item.rel_path)
        if source or keeper:
            item.classification = CLASS_DUPLICATE
            item.redundant_of = source or ""
            item.duplicate_of = keeper or ""
            removed.append(item)
            continue
        hint = redundancy.possible.get(item.rel_path)
        if hint and TAG_POSSIBLE_REDUNDANT not in item.tags:
            item.tags.append(TAG_POSSIBLE_REDUNDANT)
        kept.append(item)
    processable[:] = kept
    return removed


def scan_directory(
    root: Union[str, Path],
    registry: Optional[ParserRegistry] = None,
    strict: bool = False,
    ignore_dirs: Optional[Set[str]] = None,
    include: Optional[str] = None,
    exclude: Optional[str] = None,
    additional_can_process: Optional[Callable[[Path], bool]] = None,
    max_files: Optional[int] = None,
    max_depth: Optional[int] = None,
    matlab_project: bool = False,
) -> DirectoryScanResult:
    """
    Traverse directory tree and classify every file (phase-one validation).

    - Skips directories in IGNORE_DIRS (or ignore_dirs), gitignored paths,
      and skips dot files, symlinks, and empty files (they are not included in any list).
    - If include is set, only files whose name matches one of the glob patterns are considered
      (e.g. include="*.pdf,*.md"). If exclude is set, files matching any exclude pattern are
      skipped (e.g. exclude="drafts/" for path prefix, or "*.tmp" for name glob).
    - Classifies remaining files:
      - processable: ParserRegistry has a parser, an additional parser backend
        accepts it, or is_text_file (code/docs/config)
      - unsupported: everything else

    Args:
        root: Directory path to scan.
        registry: Parser registry for processable detection. Defaults to get_registry().
        strict: If True, raise UnsupportedDirectoryFilesError when any unsupported file exists.
                If False, append warnings and continue (unsupported list still populated).
        ignore_dirs: Directory names or relative paths (to root) to skip. E.g. "parse", "parse/", "./storage/".
        include: Comma-separated glob patterns for file names; only matching files are included
                 (e.g. "*.pdf,*.md"). If not set, all files (subject to exclude) are considered.
        exclude: Comma-separated patterns: trailing '/' = path prefix (e.g. "drafts/"),
                 else glob on file name (e.g. "*.tmp").
        additional_can_process: Optional capability check for parser backends
            outside ParserRegistry.
        max_files: Optional maximum number of selected files admitted by the scan.
        max_depth: Optional maximum nested directory depth below the root.
        matlab_project: True only when the importer declared this directory a
            MATLAB/Simulink project (``args.matlab=true``). Nothing is detected:
            without the flag no MATLAB rule applies and the tree is scanned as an
            ordinary directory.

    Returns:
        DirectoryScanResult with processable, unsupported, warnings.

    Raises:
        InvalidArgumentError: When a configured directory safety limit is exceeded.
        UnsupportedDirectoryFilesError: When strict=True and there is at least one unsupported file.
        FileNotFoundError: When root does not exist.
        NotADirectoryError: When root is not a directory.
    """
    root = Path(root).resolve()
    if not root.exists():
        raise FileNotFoundError(f"Directory does not exist: {root}")
    if not root.is_dir():
        raise NotADirectoryError(f"Not a directory: {root}")

    limits = {
        "max_files": max_files,
        "max_depth": max_depth,
    }
    for name, value in limits.items():
        if value is None:
            continue
        if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
            raise InvalidArgumentError(f"directory.{name} must be a positive integer")
    effective_registry = registry if registry is not None else get_registry()
    include_patterns = _parse_patterns(include)
    exclude_patterns = _parse_patterns(exclude)
    gitignore_matcher = GitignoreMatcher(root)
    matlab_ignore = _matlab_build_ignore(root) if matlab_project else None
    matlab_project = matlab_ignore is not None

    # Normalize ignore_dirs:
    # - If caller passed a comma-separated string (common from CLI/HTTP),
    #   split it into a set of entries.
    # - If already a set/list-like, keep as is.
    ignore_dirs_set: Optional[Set[str]]
    if isinstance(ignore_dirs, str):
        entries = _parse_patterns(ignore_dirs)
        ignore_dirs_set = set(entries) if entries else None
    else:
        ignore_dirs_set = ignore_dirs

    result = DirectoryScanResult(root=root)
    selected_file_count = 0
    for dir_path_str, dir_names, file_names in os.walk(root, topdown=True):
        dir_path = Path(dir_path_str)
        try:
            relative_dir_path = dir_path.relative_to(root)
            directory_depth = len(relative_dir_path.parts)
        except ValueError:
            relative_dir_path = Path("<outside-root>")
            directory_depth = max_depth + 1 if max_depth is not None else 0
        if max_depth is not None and directory_depth > max_depth:
            display_path = _normalize_rel_path(str(relative_dir_path))
            raise InvalidArgumentError(
                f"Directory depth exceeds limit: depth={directory_depth}, "
                f"max_depth={max_depth}, path={display_path}"
            )
        dir_spec = gitignore_matcher.spec_for_dir(dir_path)

        # Prune subdirectories in-place so os.walk won't descend into them
        kept = []
        for d in dir_names:
            sub = dir_path / d
            skip, reason = _should_skip_directory(sub, root, ignore_dirs_set)
            if (
                skip
                and matlab_project
                and reason == "IGNORE_DIRS"
                and sub.name.casefold() in {"bin", "build"}
            ):
                # MATLAB projects keep tool binaries (bin/) and generated
                # outputs (build/) addressable so classification can import or
                # record each file. Other projects keep the global pruning.
                skip = False
            if skip:
                skipped_path = _normalize_rel_path(str(sub.relative_to(root)))
                result.skipped.append(f"{skipped_path} ({reason})")
                if matlab_project and reason == "IGNORE_DIRS":
                    from openviking.parse.parsers.matlab.classification import (
                        BUILD_OUTPUT_DIR_NAMES,
                        classify_directory,
                    )

                    if sub.name.casefold() in BUILD_OUTPUT_DIR_NAMES:
                        result.skipped_details.append(classify_directory(skipped_path))
                continue

            if gitignore_matcher.is_ignored_dir(sub, dir_spec):
                skipped_path = str(sub.relative_to(root))
                skipped_path = _normalize_rel_path(skipped_path)
                result.skipped.append(f"{skipped_path} (gitignore)")
                continue

            if matlab_ignore and matlab_ignore.is_build_dir(sub):
                skipped_path = _normalize_rel_path(str(sub.relative_to(root)))
                if matlab_project:
                    from openviking.parse.parsers.matlab.classification import classify_path

                    for generated in sorted(sub.rglob("*")):
                        if not generated.is_file():
                            continue
                        generated_rel = _normalize_rel_path(str(generated.relative_to(root)))
                        labels = classify_path(generated_rel)
                        result.skipped.append(f"{generated_rel} ({MATLAB_BUILD_REASON})")
                        result.skipped_details.append(labels)
                else:
                    result.skipped.append(f"{skipped_path} ({MATLAB_BUILD_REASON})")
                continue

            kept.append(d)

        dir_names[:] = kept

        for name in file_names:
            file_path = dir_path / name
            try:
                rel_path = str(file_path.relative_to(root))
            except ValueError:
                rel_path = str(file_path)
            rel_path_norm = _normalize_rel_path(rel_path)

            skip, reason = _should_skip_file(file_path)
            if skip:
                result.skipped.append(f"{rel_path} ({reason})")
                continue
            if gitignore_matcher.is_ignored_file(file_path, dir_spec):
                result.skipped.append(f"{rel_path} (gitignore)")
                continue
            labels = None
            if matlab_project:
                from openviking.parse.parsers.matlab.classification import (
                    ACTION_AGGREGATE,
                    ACTION_ATTACH,
                    ACTION_EXCLUDE,
                    ACTION_IMPORT,
                    classify_path,
                )

                labels = classify_path(rel_path_norm)
            if matlab_ignore and matlab_ignore.is_derived_file(file_path):
                result.skipped.append(f"{rel_path_norm} ({MATLAB_BUILD_REASON})")
                if labels is not None:
                    labels["reason"] = MATLAB_BUILD_REASON
                    result.skipped_details.append(labels)
                continue
            if labels is not None and labels["action"] == ACTION_EXCLUDE:
                result.skipped.append(f"{rel_path_norm} ({MATLAB_BUILD_REASON})")
                result.skipped_details.append(labels)
                continue
            if labels is not None and labels["action"] == ACTION_AGGREGATE:
                # Project state stays out of the resource tree but is recorded in
                # the aggregation table, so nothing disappears without a trace.
                result.aggregated.append(_matlab_aggregated(file_path, rel_path_norm, labels))
                continue

            if include_patterns and not _matches_include(name, include_patterns):
                result.skipped.append(f"{rel_path} (excluded by include filter)")
                continue
            if exclude_patterns and _matches_exclude(rel_path_norm, name, exclude_patterns):
                result.skipped.append(f"{rel_path} (excluded by exclude filter)")
                continue

            accepted_by_additional_parser = bool(
                additional_can_process and additional_can_process(file_path)
            )
            if max_files is not None:
                selected_file_count += 1
            if max_files is not None and selected_file_count > max_files:
                raise InvalidArgumentError(
                    f"Directory file count exceeds limit: count={selected_file_count}, "
                    f"max_files={max_files}, path={rel_path_norm}"
                )
            classification = (
                CLASS_PROCESSABLE
                if accepted_by_additional_parser
                else _classify_file(file_path, effective_registry)
            )
            if labels is not None and labels["action"] in (ACTION_ATTACH, ACTION_IMPORT):
                # The table is authoritative for project files: apart from the
                # build/cache rule, an entry is kept as a page or as its original
                # bytes, never dropped for being unknown to the global allowlist.
                classification = CLASS_PROCESSABLE
            classified = ClassifiedFile(
                path=file_path,
                rel_path=rel_path_norm,
                classification=classification,
                categories=list(labels["categories"]) if labels else [],
                tags=list(labels["tags"]) if labels else [],
                location=str(labels["location"]) if labels else "",
                action=str(labels["action"]) if labels else "",
                summary=str(labels.get("summary", "")) if labels else "",
            )
            if classification == CLASS_PROCESSABLE:
                result.processable.append(classified)
            else:
                result.unsupported.append(classified)

    if matlab_project:
        result.duplicates.extend(_matlab_redundancy(root, result.processable))

    if result.unsupported:
        unsupported_paths = [f.rel_path for f in result.unsupported]
        msg = (
            f"Directory contains {len(result.unsupported)} unsupported file(s). "
            f"Unsupported: {unsupported_paths[:10]}{'...' if len(unsupported_paths) > 10 else ''}"
        )
        if strict:
            logger.info(
                "Directory rejected for unsupported files total=%d", len(result.unsupported)
            )
            raise UnsupportedDirectoryFilesError(msg, unsupported_paths)
        else:
            logger.info(
                "Unsupported directory files skipped total=%d degraded=true",
                len(result.unsupported),
            )
            result.warnings.append(msg)

    result.processable.sort(key=lambda x: x.rel_path)
    result.unsupported.sort(key=lambda x: x.rel_path)
    result.aggregated.sort(key=lambda x: x.rel_path)
    result.duplicates.sort(key=lambda x: x.rel_path)
    result.skipped.sort()
    result.skipped_details.sort(key=lambda item: item.get("path", ""))
    result.matlab_project = matlab_project
    result.warnings.sort()
    return result
