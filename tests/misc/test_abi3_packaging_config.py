import importlib.util
import runpy
import sys
from pathlib import Path

import pytest
import setuptools
import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]


def _read_text(relative_path: str) -> str:
    return (REPO_ROOT / relative_path).read_text(encoding="utf-8")


def test_packaging_only_includes_abi3_engine_extensions():
    setup_py = _read_text("setup.py")
    pyproject = _read_text("pyproject.toml")

    assert "storage/vectordb/engine/*.abi3.so" in setup_py
    assert "storage/vectordb/engine/*.abi3.so" in pyproject
    assert "storage/vectordb/engine/*.dll" not in setup_py
    assert "storage/vectordb/engine/*.dll" not in pyproject
    assert "storage/vectordb/engine/*.so" not in setup_py
    assert "storage/vectordb/engine/*.so" not in pyproject


def test_windows_engine_loader_registers_dll_search_paths():
    engine_init = _read_text("openviking/storage/vectordb/engine/__init__.py")

    assert "add_dll_directory" in engine_init
    assert "module_path" in engine_init
    assert 'package_root / "lib"' in engine_init
    assert 'package_root / "bin"' in engine_init


def test_setup_no_longer_bundles_mingw_runtime_dlls_for_engine():
    setup_py = _read_text("setup.py")

    assert "WINDOWS_ENGINE_RUNTIME_DLL_PATTERNS" not in setup_py
    assert "_stage_windows_engine_runtime_dlls" not in setup_py


def test_release_workflows_default_to_single_cp310_and_drop_pybind11():
    build_workflow = _read_text(".github/workflows/_build.yml")
    release_workflow = _read_text(".github/workflows/release.yml")
    lite_workflow = _read_text(".github/workflows/_test_lite.yml")
    full_workflow = _read_text(".github/workflows/_test_full.yml")
    codeql_workflow = _read_text(".github/workflows/_codeql.yml")
    uv_lock = _read_text("uv.lock")

    assert "default: '[\"3.10\"]'" in build_workflow
    assert "default: '[\"3.10\"]'" in release_workflow
    assert "python_json: ${{ inputs.python_json || '[\"3.10\"]' }}" in release_workflow

    for workflow_text in (
        build_workflow,
        lite_workflow,
        full_workflow,
        codeql_workflow,
    ):
        assert "pybind11" not in workflow_text
    assert 'name = "pybind11"' not in uv_lock


def test_ci_plan_keeps_marketplace_checks():
    plan = runpy.run_path(str(REPO_ROOT / ".github/scripts/ci_plan.py"))["plan"]

    selection = plan([".claude-plugin/marketplace.json"])

    assert selection["plugins_changed"]
    assert not selection["deps_changed"]


def test_build_workflow_smoke_tests_windows_wheel_engine_import():
    build_workflow = _read_text(".github/workflows/_build.yml")

    assert "Smoke test built wheel (Windows)" in build_workflow
    assert "python -m pip install --force-reinstall dist/*.whl" in build_workflow
    assert 'cd "$RUNNER_TEMP"' in build_workflow
    assert "import openviking.storage.vectordb.engine as engine" in build_workflow
    assert "engine.ENGINE_VARIANT" in build_workflow


def test_build_workflow_smoke_tests_linux_and_macos_ragfs_binding_import():
    build_workflow = _read_text(".github/workflows/_build.yml")

    assert "Smoke test built wheel (Linux)" in build_workflow
    assert "Smoke test built wheel (macOS)" in build_workflow
    assert "from openviking.pyagfs import get_binding_client" in build_workflow
    assert "Loaded RAGFS binding client" in build_workflow


def test_build_workflow_smoke_tests_import_ov_svr_binding_on_every_platform():
    build_workflow = _read_text(".github/workflows/_build.yml")

    for step_name in (
        "Smoke test built wheel (Linux)",
        "Smoke test built wheel (macOS)",
        "Smoke test built wheel (Windows)",
    ):
        assert step_name in build_workflow
        step = build_workflow.split(step_name, maxsplit=1)[1].split("\n    - name:", maxsplit=1)[0]
        assert "import openviking.lib.ov_svr_python" in step


def test_pr_workflow_tests_rust_server_crates_when_native_code_changes():
    pr_workflow = yaml.safe_load(_read_text(".github/workflows/pr.yml"))
    plan = runpy.run_path(str(REPO_ROOT / ".github/scripts/ci_plan.py"))["plan"]

    job = pr_workflow["jobs"]["rust-svr-tests"]
    assert job["needs"] == "check-deps"
    assert "needs.check-deps.outputs.deps_changed == 'true'" in job["if"]
    assert job["steps"][-1]["run"] == "cargo test --locked -p ov-svr-volcengine"
    # The gate the job listens on must open for server crate changes.
    assert plan(["crates/ov_svr/volcengine/src/lib.rs"])["deps_changed"]


def test_setup_extracts_windows_native_extensions_from_maturin_wheels(monkeypatch):
    setup_py = _read_text("setup.py")
    ragfs_manifest = _read_text("crates/ragfs/Cargo.toml")

    # The parameterized extractor must keep covering every Rust binding
    # crate: Windows .pyd artifacts and stable-ABI .so/.pyd artifacts alike.
    assert 'basename == f"{module_name}.pyd"' in setup_py
    assert 'basename.startswith(f"{module_name}.abi3.")' in setup_py
    assert 'module_name="ragfs_python"' in setup_py
    assert 'module_name="ov_svr_python"' in setup_py
    assert "stable-ABI native extension" in setup_py
    assert (
        'sqlx = { version = "0.8", default-features = false, '
        'features = ["runtime-tokio", "sqlite", "mysql"] }'
    ) in ragfs_manifest

    monkeypatch.setattr(setuptools, "setup", lambda *args, **kwargs: None)
    spec = importlib.util.spec_from_file_location("test_setup_module", REPO_ROOT / "setup.py")
    setup_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(setup_mod)
    builder = object.__new__(setup_mod.OpenVikingBuildExt)

    monkeypatch.delenv("OV_REQUIRE_RAGFS_BUILD", raising=False)
    monkeypatch.delenv("OV_SKIP_RAGFS_BUILD", raising=False)
    monkeypatch.setattr(sys, "argv", ["setup.py", "build_ext", "--inplace"])
    assert builder._should_require_ragfs_artifact() is True

    monkeypatch.setenv("OV_SKIP_RAGFS_BUILD", "1")
    assert builder._should_require_ragfs_artifact() is False

    monkeypatch.setattr(sys, "argv", ["setup.py", "bdist_wheel"])
    assert builder._should_require_ragfs_artifact() is True

    monkeypatch.setenv("OV_REQUIRE_RAGFS_BUILD", "0")
    assert builder._should_require_ragfs_artifact() is False

    monkeypatch.setenv("OV_REQUIRE_RAGFS_BUILD", "1")
    monkeypatch.setattr(sys, "argv", ["setup.py", "build_ext", "--inplace"])
    assert builder._should_require_ragfs_artifact() is True


def test_package_data_ships_every_vendored_rust_binding():
    setup_py = _read_text("setup.py")
    pyproject = _read_text("pyproject.toml")

    # setup.py and pyproject.toml both declare package data; keep them in sync.
    for module_name in ("ragfs_python", "ov_svr_python"):
        for suffix in (".so", ".pyd"):
            pattern = f'"lib/{module_name}*{suffix}"'
            assert pattern in setup_py
            assert pattern in pyproject


def test_windows_abi3_backend_uses_stable_python_linkage():
    setup_py = _read_text("setup.py")
    src_cmake = _read_text("src/CMakeLists.txt")

    assert "OV_PYTHON_SABI_LIBRARY" in setup_py
    assert "python3.dll" in setup_py
    assert "OV_PYTHON_SABI_LIBRARY" in src_cmake
    assert "Python3::Python" not in src_cmake


def test_build_workflow_no_longer_defines_windows_python312_verify_job():
    build_workflow = _read_text(".github/workflows/_build.yml")

    assert "verify-windows-abi3-wheel-on-python312:" not in build_workflow
    assert "Smoke test Windows abi3 wheel on Python 3.12" not in build_workflow


def test_abi3_backend_releases_gil_and_rejects_invalid_storage_op_type():
    backend_source = _read_text("src/abi3_engine_backend.cpp")

    assert "PyEval_SaveThread" in backend_source
    assert "PyEval_RestoreThread" in backend_source
    assert "Invalid storage op type" in backend_source


def test_repo_no_longer_contains_pybind11_engine_bindings():
    assert not (REPO_ROOT / "src" / "pybind11_interface.cpp").exists()
    assert not (REPO_ROOT / "src" / "cpu_feature_probe.cpp").exists()
    assert not (REPO_ROOT / "src" / "py_accessors.h").exists()


def test_native_bundle_preserves_commit_and_contents(tmp_path, monkeypatch):
    spec = importlib.util.spec_from_file_location(
        "native_bundle", REPO_ROOT / ".github/scripts/native_bundle.py"
    )
    bundle = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bundle)
    context = bundle.identity(REPO_ROOT)
    source_commit = context["sha"]
    monkeypatch.setattr(bundle, "identity", lambda root: context.copy())
    files = {
        "openviking/bin/ov": b"cli",
        "openviking/lib/ragfs_python.abi3.so": b"ragfs",
        "openviking/lib/ov_svr_python.abi3.so": b"svr",
        "openviking/storage/vectordb/engine/_x86_sse3.abi3.so": b"engine",
    }
    for name, content in files.items():
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
    archive = tmp_path / "runtime.tar.gz"
    bundle.pack(tmp_path, archive)
    for name in files:
        (tmp_path / name).unlink()

    context["sha"] = "different-commit"
    with pytest.raises(ValueError, match="sha"):
        bundle.restore(tmp_path, archive)
    assert not any((tmp_path / name).exists() for name in files)

    context["sha"] = source_commit
    bundle.restore(tmp_path, archive)
    assert {name: (tmp_path / name).read_bytes() for name in files} == files
