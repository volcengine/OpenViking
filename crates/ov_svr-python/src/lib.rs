// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
//! Unified Python bindings for the `ov_svr` family of Rust crates.
//!
//! One native module (`ov_svr_python`, flat artifact like `ragfs_python`)
//! exposes one submodule per `crates/ov_svr/*` core crate. Adding a family
//! member means: a core crate under `crates/ov_svr/<name>/`, a bindings file
//! `src/<name>.rs` here, and one `add_submodule` line below — no new Python
//! extension artifacts.
//!
//! These bindings are deliberately thin and stateless; the friendly,
//! documented Python API lives in `openviking/pysvr/<name>/` and calls into
//! this module lazily via `openviking.pysvr.load_native`.

use pyo3::prelude::*;
use pyo3::types::PyModule;

mod volcengine;

#[pymodule]
fn ov_svr_python(module: &Bound<'_, PyModule>) -> PyResult<()> {
    let volcengine = PyModule::new(module.py(), "volcengine")?;
    volcengine.add_function(wrap_pyfunction!(volcengine::sign_request, &volcengine)?)?;
    volcengine.add_class::<volcengine::HttpClient>()?;
    volcengine.add(
        "ConnectionError",
        module.py().get_type::<volcengine::ConnectionError>(),
    )?;
    volcengine.add(
        "InvalidRequestError",
        module.py().get_type::<volcengine::InvalidRequestError>(),
    )?;
    module.add_submodule(&volcengine)?;
    Ok(())
}
