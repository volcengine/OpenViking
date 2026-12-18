import importlib.util
import os
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest
import setuptools

import openviking.pyagfs as pyagfs

REPO_ROOT = Path(__file__).resolve().parents[2]


def _load_setup_module(monkeypatch):
    monkeypatch.setattr(setuptools, "setup", lambda **kwargs: None)
    spec = importlib.util.spec_from_file_location(
        "_openviking_setup_for_test", REPO_ROOT / "setup.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_source_build_fails_when_ragfs_native_binding_cannot_be_compiled(monkeypatch):
    setup_module = _load_setup_module(monkeypatch)
    monkeypatch.setattr(sys, "argv", ["setup.py", "build_ext", "--inplace"])
    monkeypatch.setattr(
        setup_module.importlib.util,
        "find_spec",
        lambda name: object() if name == "maturin" else None,
    )

    def _fail(*args, **kwargs):
        raise subprocess.CalledProcessError(
            1,
            args[0],
            stderr=b"openssl-sys: Could not find directory of OpenSSL installation",
        )

    monkeypatch.setattr(setup_module.subprocess, "run", _fail)

    builder = setup_module.OpenVikingBuildExt.__new__(setup_module.OpenVikingBuildExt)

    with pytest.raises(RuntimeError, match="libssl-dev"):
        builder._build_maturin_native_artifact(
            crate_dir=REPO_ROOT / "crates" / "ragfs-python",
            module_name="ragfs_python",
            label="ragfs-python",
        )


def test_missing_ragfs_binding_preserves_underlying_import_error(monkeypatch):
    monkeypatch.setitem(sys.modules, "ragfs_python", None)
    monkeypatch.setattr(pyagfs, "_find_ragfs_so", lambda: None)

    with pytest.raises(ImportError, match="import of ragfs_python halted"):
        pyagfs._load_rust_module()


def test_pyagfs_import_warning_includes_underlying_import_error():
    code = textwrap.dedent(
        """
        import logging
        import sys

        sys.modules["ragfs_python"] = None
        logging.basicConfig(level=logging.WARNING, stream=sys.stderr)
        import openviking.pyagfs
        """
    )
    env = dict(os.environ)
    env["PYTHONPATH"] = str(REPO_ROOT) + os.pathsep + env.get("PYTHONPATH", "")

    result = subprocess.run(
        [sys.executable, "-c", code],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
    )

    assert result.returncode == 0, result.stderr
    assert "import of ragfs_python halted" in result.stdout + result.stderr


def test_explicit_skip_allows_source_build_without_native_binding(monkeypatch):
    setup_module = _load_setup_module(monkeypatch)
    monkeypatch.setattr(sys, "argv", ["setup.py", "build_ext", "--inplace"])
    monkeypatch.setenv("OV_SKIP_RAGFS_BUILD", "1")
    monkeypatch.setattr(setup_module.importlib.util, "find_spec", lambda name: None)

    builder = setup_module.OpenVikingBuildExt.__new__(setup_module.OpenVikingBuildExt)

    assert (
        builder._build_maturin_native_artifact(
            crate_dir=REPO_ROOT / "crates" / "ragfs-python",
            module_name="ragfs_python",
            label="ragfs-python",
        )
        is None
    )
