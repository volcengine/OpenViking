import re
from pathlib import Path

SKILL_PATH = Path(__file__).resolve().parents[2] / "examples/skills/ov-server-operate/SKILL.md"


def _step(text: str, heading: str, next_heading: str) -> str:
    step = text.split(heading, 1)[1]
    return step.split(next_heading, 1)[0]


def _read_skill() -> str:
    return SKILL_PATH.read_text(encoding="utf-8")


def test_uv_installer_is_pinned_verified_inspected_and_not_piped_to_shell():
    step = _step(_read_skill(), "### Step 1: Install uv", "### Step 2:")
    versions = re.findall(
        r"https://astral\.sh/uv/(\d+\.\d+\.\d+)/install\.sh", step
    )
    assert len(set(versions)) == 1
    assert not re.search(r"\|\s*(?:sh|bash)\b", step)

    download = re.search(r"curl\s+.*install\.sh.*-o\s+\S+", step)
    verify = re.search(r"(?:sha256sum\s+-c|shasum\s+-a\s+256)", step)
    inspect = re.search(r"\b(?:less|sed|cat)\s+\S*install\.sh", step)
    execute = re.search(r"^\s*(?:sh|bash)\s+\S*install\.sh\s*$", step, re.M)
    assert download and verify and inspect and execute
    assert re.search(r"\b[0-9a-f]{64}\b", step)
    assert download.start() < verify.start() < inspect.start() < execute.start()


def test_openviking_install_and_upgrade_example_pins_tested_version():
    step = _step(
        _read_skill(),
        "### Step 3: Activate and Install OpenViking",
        "### Step 4:",
    )
    install_commands = [line for line in step.splitlines() if "uv pip install" in line]
    assert install_commands
    versions = set()
    for command in install_commands:
        match = re.search(r"openviking==(\d+\.\d+\.\d+)", command)
        assert match, command
        versions.add(match.group(1))
    assert len(versions) == 1
