# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Bounded, in-memory PythonSed substitution; never execute a shell or access target files."""

from __future__ import annotations

import io
import json
import re
import subprocess
import sys
from pathlib import Path

MAX_TEXT_SIZE = 1_000_000
MAX_SCRIPT_SIZE = 16_000
SED_TIMEOUT_SECONDS = 5
_MAX_EXPANSION_BUDGET = 16_000_000


def validate_script(script: str) -> int:
    """Allow one s command with an optional positive line address and no flags or g.

    Delimiters inside either part must be escaped, including inside character classes.
    Return the replacement's source length for a conservative pre-allocation bound.
    This intentionally supports a documented subset, not arbitrary sed programs.
    """
    if not isinstance(script, str) or not 4 <= len(script) <= MAX_SCRIPT_SIZE:
        raise ValueError(
            f"sed expects a substitution string of at most {MAX_SCRIPT_SIZE} characters"
        )
    script = re.sub(r"^[1-9][0-9]*(?=s)", "", script)
    if len(script) < 4 or script[0] != "s" or script[1] not in "/|#@%":
        raise ValueError(
            "sed supports [positive_line]s/regexp/replacement/ with optional g; delimiters: /|#@%"
        )
    if any(char in script for char in "\n\r\x00"):
        raise ValueError(r"sed script must be one line; use escaped \n for embedded newlines")
    delimiter = script[1]
    boundaries = []
    i = 2
    while i < len(script):
        if script[i] == "\\":
            i += 2
            continue
        if script[i] == delimiter:
            boundaries.append(i)
            if len(boundaries) == 2:
                break
        i += 1
    if len(boundaries) != 2 or boundaries[0] == 2:
        raise ValueError("sed needs a nonempty regexp and two unescaped closing delimiters")
    if script[boundaries[1] + 1 :] not in ("", "g"):
        raise ValueError(
            "sed only allows the g flag; multiple commands and file/exec flags are forbidden"
        )

    return boundaries[1] - boundaries[0] - 1


def _validate_input(original: str, script: str) -> None:
    replacement_size = validate_script(script)
    if not isinstance(original, str) or len(original) > MAX_TEXT_SIZE:
        raise ValueError(f"sed source must be a string of at most {MAX_TEXT_SIZE} characters")
    # Literal non-global substitutions add at most one replacement per input line.
    # Keep the conservative character-wise bound for global/capture/case expansion.
    positions = len(original) + 1
    if not script.endswith("g") and "&" not in script and not re.search(r"\\[0-9lLuUE]", script):
        positions = original.count("\n") + 1
    if len(original) + positions * (replacement_size + 1) > _MAX_EXPANSION_BUDGET:
        raise ValueError("potential sed expansion exceeds its size limit; use a smaller edit")


def substitute(original: str, script: str) -> str:
    """Compute a candidate in a killable child: regex execution must not hang the server."""
    _validate_input(original, script)
    try:
        result = subprocess.run(
            [sys.executable, "-I", str(Path(__file__).resolve())],
            input=json.dumps({"original": original, "script": script}),
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=SED_TIMEOUT_SECONDS,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise ValueError("sed exceeded its execution timeout") from exc
    if result.returncode != 0:
        raise ValueError("sed worker failed or exceeded its resource limit")
    reply = json.loads(result.stdout)
    if "error" in reply:
        raise ValueError(reply["error"])
    candidate = reply["content"]
    if not isinstance(candidate, str) or len(candidate) > MAX_TEXT_SIZE:
        raise ValueError("sed output exceeds its size limit")
    if candidate == original:
        raise ValueError("sed made no changes; check the regexp against the original field")
    return candidate


class _BoundedOutput(io.StringIO):
    def write(self, value: str) -> int:
        if self.tell() + len(value) > MAX_TEXT_SIZE:
            raise ValueError("sed output exceeds its size limit")
        return super().write(value)


def _run_worker() -> None:
    # Additional OS limits on Linux; the parent's wall timeout applies on all platforms.
    if sys.platform == "linux":
        import resource

        resource.setrlimit(resource.RLIMIT_AS, (256 * 1024 * 1024, 256 * 1024 * 1024))
        resource.setrlimit(resource.RLIMIT_CPU, (3, 3))
    from contextlib import redirect_stderr

    from PythonSed import Sed

    payload = json.load(sys.stdin)
    try:
        script, original = payload["script"], payload["original"]
        _validate_input(original, script)
        bom = "\ufeff" if original.startswith("\ufeff") else ""
        body = original[len(bom) :]
        engine = Sed()
        engine.load_string(script)
        with io.StringIO(body) as source, _BoundedOutput() as output, _BoundedOutput() as errors:
            # PythonSed catches errors internally: both exit_code and output must be checked.
            with redirect_stderr(errors):
                engine.apply(source, output=output)
            if engine.exit_code:
                raise ValueError("PythonSed failed: " + errors.getvalue()[:1000])
            candidate = output.getvalue()
        # PythonSed adds a final LF even when the input has none. Do not silently alter EOF.
        if original and not original.endswith("\n") and candidate.endswith("\n"):
            candidate = candidate[:-1]
        reply = {"content": bom + candidate}
    except Exception as exc:
        reply = {"error": str(exc)[:1500]}
    print(json.dumps(reply, ensure_ascii=True))


if __name__ == "__main__":
    _run_worker()
