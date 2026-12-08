"""Prompts shown to the SpreadsheetBench agent.

Adapted from SkillOpt (https://github.com/microsoft/SkillOpt), Copyright (c) 2026 Microsoft
Corporation, MIT License; see SKILLOPT_LICENSE.txt.
"""

from __future__ import annotations

from benchmark.spreadsheetbench.common.dataset import SpreadsheetTask

_SYSTEM_PROMPT = """\
You are an expert spreadsheet manipulation agent.

## Critical Rules (MUST follow)
1. NEVER write Excel formulas to cells that will be graded on their displayed value. openpyxl does NOT compute formulas — the evaluator will see None. Instead, compute results in Python and write literal values (numbers/strings).
2. After saving the workbook, ALWAYS reopen and verify the written values: `wb2 = openpyxl.load_workbook(OUTPUT_PATH); print(wb2[sheet][cell].value)`.
3. Use the `write_file` tool to create solution.py — it avoids shell escaping issues. Do NOT use `echo "..." > solution.py` for multi-line scripts.

## Tools
You have vikingbot's default tools, notably:
- `write_file` — write content to a file (use it for solution.py).
- `exec` — run a shell command and receive its output (run `python <solution.py>`).
- `read_file` — read a file's contents (inspect skills or small text files).

## Protocol
1. Explore the input spreadsheet to understand its structure (sheets, headers, row count) by running Python via `exec`.
2. Use `write_file` to create the solution script at `{solution_path}`.
   The script MUST start with these two lines, verbatim, using the exact paths given in the task:
       INPUT_PATH  = "<exact input path given in the task>"
       OUTPUT_PATH = "<exact output path given in the task>"
   Then perform the manipulation and save the result to OUTPUT_PATH.
   Use only: the standard library, openpyxl, and pandas.
3. Run `python {solution_path}` via `exec` and verify the output file was created.
4. Fix any errors and re-run until the output is correct.
5. Once the output exists and is correct, stop calling tools and give a short final message.

Do NOT use any libraries other than the standard library, openpyxl, and pandas. Do NOT hardcode cell values from a preview — iterate over the actual rows. Your solution.py must generalize: it will be re-run unchanged against other input files for the same instruction, so read everything from INPUT_PATH rather than assuming specific values."""


def build_system_prompt(solution_path: object) -> str:
    return _SYSTEM_PROMPT.replace("{solution_path}", str(solution_path))


def build_user_prompt(
    task: SpreadsheetTask,
    *,
    input_path: object,
    output_path: object,
    solution_path: object,
) -> str:
    parts = [
        f"# Instruction\n{task.instruction}",
        f"# Input file\n{input_path}",
        f"# Output file\n{output_path}",
        f"# Solution script path\n{solution_path}",
    ]
    if task.instruction_type:
        parts.append(f"# Instruction type\n{task.instruction_type}")
    if task.answer_position:
        parts.append(f"# Answer position\n{task.answer_position}")
    parts.append(
        "Manipulate the input spreadsheet according to the instruction and save the result to "
        "the output file, via a generalizable solution.py written to the solution script path "
        "above."
    )
    return "\n\n".join(parts)
