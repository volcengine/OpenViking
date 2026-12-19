"""Python entry points for the ``ov_svr`` family of Rust crates.

Import-path layout (mirrors the Cargo layout):

    crates/ov_svr/<name>/        pure Rust cores (e.g. ``volcengine``)
    crates/ov_svr-python/        ONE unified PyO3 crate binding all cores,
                                 producing a single native module
                                 ``ov_svr_python`` (flat artifact, exactly
                                 like ``ragfs_python``) with a submodule per
                                 core: ``ov_svr_python.<name>``
    openviking/pysvr/<name>/     friendly Python API per submodule

Adding a family member therefore means: a core crate under
``crates/ov_svr/<name>/``, a bindings file ``crates/ov_svr-python/src/<name>.rs``
registered in its ``lib.rs``, and a Python package ``openviking/pysvr/<name>/``
calling :func:`load_native` — still exactly one extension artifact
(``ov_svr_python.abi3.so``) to build, vendor, and load.

This package is the shared loader for that family. It resolves the native
module ``ov_svr_python`` by

1. importing a pip/maturin-installed module first (development workflow:
   ``maturin develop``), then
2. falling back to the vendored extension in ``openviking/lib/``
   (release wheels ship ``ov_svr_python.abi3.so`` there).

Submodules stay lazy: importing ``openviking.pysvr`` never loads native code;
each ``openviking.pysvr.<name>`` package calls :func:`load_native` on first
use, so a missing extension degrades into a clear ImportError at call time
instead of breaking imports elsewhere.
"""

import glob
import importlib
import importlib.util
import sys
import sysconfig
from pathlib import Path
from types import ModuleType

#: The single native module name for the whole ov_svr family.
NATIVE_MODULE = "ov_svr_python"

# Directory that ships pre-built native libraries (Rust .so/.pyd/.dylib),
# same convention as the ragfs_python vendored extension.
_LIB_DIR = Path(__file__).resolve().parent.parent / "lib"

#: Native modules already resolved by :func:`load_native`, keyed by module
#: name. Only successful loads are stored, so a missing extension keeps
#: raising ImportError on every call instead of being remembered.
_NATIVE_CACHE: dict[str, ModuleType] = {}


def _is_compatible_native_extension(path: str, module_name: str, ext_suffix: str) -> bool:
    """Return whether a vendored ``ov_svr`` extension can load here."""
    name = Path(path).name
    if not name.startswith(module_name):
        return False

    # CPython-specific extensions are only safe for the exact running
    # interpreter ABI tag. Reject both Unix-style `.cpython-312-...` and
    # Windows-style `.cp312-...` artifacts unless they match EXT_SUFFIX.
    if name.startswith(f"{module_name}.cp") and not name.startswith(f"{module_name}.abi3."):
        return name == f"{module_name}{ext_suffix}"

    # Stable ABI artifacts are intentionally interpreter-independent.
    if name.startswith(f"{module_name}.abi3."):
        return True

    # Keep accepting generic platform extensions when projects ship them.
    return name.endswith((".so", ".dylib", ".pyd"))


def _find_native_extension(module_name: str):
    """Locate a vendored ``module_name`` extension inside ``openviking/lib/``.

    Returns the path to the ``.so`` / ``.pyd`` / ``.dylib`` file, or ``None``.
    """
    try:
        ext_suffix = sysconfig.get_config_var("EXT_SUFFIX") or ".so"
        # Exact match first: ov_svr.cpython-312-darwin.so
        exact = _LIB_DIR / f"{module_name}{ext_suffix}"
        if exact.exists():
            return str(exact)
        # Try the abi3 suffix explicitly (stable ABI).
        abi3_suffix = ".abi3.pyd" if sys.platform == "win32" else ".abi3.so"
        abi3_exact = _LIB_DIR / f"{module_name}{abi3_suffix}"
        if abi3_exact.exists():
            return str(abi3_exact)
        # Glob fallback: keep stable/generic artifacts, but never load a
        # CPython-version-specific binary whose tag differs from EXT_SUFFIX.
        patterns = (
            f"{module_name}.cpython-*",
            f"{module_name}.cp*",
            f"{module_name}.abi3.*",
            f"{module_name}.*",
        )
        for pattern in patterns:
            for match in sorted(glob.glob(str(_LIB_DIR / pattern))):
                if _is_compatible_native_extension(match, module_name, ext_suffix):
                    return match
    except Exception:  # pragma: no cover - defensive, mirrors pyagfs loader
        pass
    return None


def _load_native(module_name: str) -> ModuleType:
    """Resolve ``module_name`` on every call; :func:`load_native` caches the result."""
    try:
        return importlib.import_module(module_name)
    except ImportError:
        pass

    so_path = _find_native_extension(module_name)
    if so_path:
        spec = importlib.util.spec_from_file_location(module_name, so_path)
        if spec is not None and spec.loader is not None:
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            return module

    raise ImportError(f"{module_name} native library is not available")


def load_native(module_name: str = NATIVE_MODULE) -> ModuleType:
    """Load the ``ov_svr_python`` native extension (by default) or another module.

    Prefers a pip-installed module (``maturin develop``), then falls back to
    the vendored extension in ``openviking/lib/``. Raises ``ImportError`` when
    neither is available.

    The resolved module is cached per module name, so the extension is loaded
    at most once per process however often callers invoke this (``sign_request``
    and ``HttpClient`` call it on every use). Failures are not cached.
    """
    module = _NATIVE_CACHE.get(module_name)
    if module is None:
        module = _load_native(module_name)
        # No lock needed: if two threads race on the first load, both get a
        # valid module and one cache entry simply wins.
        _NATIVE_CACHE[module_name] = module
    return module
