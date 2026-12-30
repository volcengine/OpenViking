#[derive(serde::Deserialize)]
struct BindingConfig {
    #[serde(default)]
    git: Option<ragfs::git::GitConfig>,
}

fn build_git_from_cfg(
    git_cfg: ragfs::git::GitConfig,
    fs: &Arc<MountableFS>,
    rt: &tokio::runtime::Runtime,
    service_name: &str,
) -> PyResult<(Option<Arc<ragfs::git::GitService>>, Option<String>)> {
    let backend = git_cfg.backend.clone();
    let vfs = fs.clone() as Arc<dyn ragfs::core::FileSystem>;
    let _guard = rt.enter();
    let svc = git::build_git_service(&git_cfg, vfs, service_name)?;
    Ok((svc, Some(backend)))
}

fn load_git_from_config(
    path: &str,
    fs: &Arc<MountableFS>,
    rt: &tokio::runtime::Runtime,
    service_name: &str,
) -> PyResult<(Option<Arc<ragfs::git::GitService>>, Option<String>)> {
    let body = std::fs::read_to_string(path)
        .map_err(|e| PyRuntimeError::new_err(format!("read config_path {}: {}", path, e)))?;
    let cfg: BindingConfig = toml::from_str(&body)
        .map_err(|e| PyRuntimeError::new_err(format!("parse config_path: {}", e)))?;
    match cfg.git {
        Some(git_cfg) => build_git_from_cfg(git_cfg, fs, rt, service_name),
        None => Ok((None, None)),
    }
}

/// RAGFS Python Binding Client.
///
/// Embeds the ragfs filesystem engine directly in the Python process.
/// API-compatible with the Go-based AGFSBindingClient.
#[pyclass]
struct RAGFSBindingClient {
    /// Mount manager: mount/unmount/list/get_*_stats/register_plugin.
    mountable: Arc<MountableFS>,
    /// Data entry point: `Stats(Encryption(Mountable))` when encrypted, else `Stats(Mountable)`.
    top: Arc<dyn FileSystem>,
    rt: tokio::runtime::Runtime,
    git_service: Option<Arc<ragfs::git::GitService>>,
    git_backend: Option<String>,
    /// PathLock manager. OpenViking always builds ragfs with PathLock enabled.
    pathlock_manager: Arc<PathLockManager>,
    /// Named cache runtimes. Closed only after mounted QueueFS instances shut down.
    cache_runtimes: HashMap<String, Arc<CacheRuntime>>,
    /// Service-scoped leases and revisions; backend selection stays inside Rust.
    coordination: Arc<CoordinationRuntime>,
    /// Write-time hooks applied before any filesystem write.
    write_hooks: WriteHookRegistry,
}

static ASYNC_FUTURE_RESOLVER: GILOnceCell<Py<PyAny>> = GILOnceCell::new();
/// Bound futures that hold a blocking-pool thread, leaving pool headroom for
/// nested blocking work such as LocalFS metadata and PathLock token updates.
static ASYNC_BLOCKING_IO_LIMIT: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();

fn async_blocking_io_limit() -> Arc<tokio::sync::Semaphore> {
    ASYNC_BLOCKING_IO_LIMIT
        .get_or_init(|| Arc::new(tokio::sync::Semaphore::new(128)))
        .clone()
}

fn async_future_resolver(py: Python<'_>) -> PyResult<Py<PyAny>> {
    let resolver = ASYNC_FUTURE_RESOLVER.get_or_try_init(py, || -> PyResult<Py<PyAny>> {
        Ok(py
            .import("openviking.pyagfs._async_bridge")?
            .getattr("resolve_future")?
            .unbind())
    })?;
    Ok(resolver.clone_ref(py))
}

fn py_err_into_value(py: Python<'_>, error: PyErr) -> Py<PyAny> {
    error.into_value(py).into_any()
}

trait AsyncConvert: Send + 'static {
    fn convert(self, py: Python<'_>) -> PyResult<Py<PyAny>>;
}

impl AsyncConvert for Vec<u8> {
    fn convert(self, py: Python<'_>) -> PyResult<Py<PyAny>> {
        Ok(PyBytes::new(py, &self).into())
    }
}

impl AsyncConvert for String {
    fn convert(self, py: Python<'_>) -> PyResult<Py<PyAny>> {
        Ok(PyString::new(py, &self).into())
    }
}

impl AsyncConvert for HashMap<String, String> {
    fn convert(self, py: Python<'_>) -> PyResult<Py<PyAny>> {
        let dict = PyDict::new(py);
        for (key, value) in self {
            dict.set_item(key, value)?;
        }
        Ok(dict.into())
    }
}

impl AsyncConvert for ragfs::core::FileInfo {
    fn convert(self, py: Python<'_>) -> PyResult<Py<PyAny>> {
        Ok(file_info_to_py_dict(py, &self)?.into())
    }
}

fn finish_asyncio_future<T: AsyncConvert>(
    event_loop: Py<PyAny>,
    resolver: Py<PyAny>,
    py_future: Py<PyAny>,
    outcome: Result<T, ragfs::core::Error>,
) {
    Python::attach(|py| {
        let (value, error) = match outcome {
            Ok(value) => match value.convert(py) {
                Ok(value) => (Some(value), None),
                Err(error) => (None, Some(py_err_into_value(py, error))),
            },
            Err(error) => (None, Some(py_err_into_value(py, to_py_err(error)))),
        };
        let _ = event_loop.bind(py).call_method1(
            "call_soon_threadsafe",
            (resolver.bind(py), py_future.bind(py), value, error),
        );
    });
}

impl RAGFSBindingClient {
    /// Run an async filesystem op on the runtime, releasing the GIL, inside the FS_CTX scope.
    ///
    /// Centralizes the GIL-detach + `FS_CTX.scope` + `block_on` pattern so every data method
    /// shares one implementation (no per-method duplication).
    fn run_scoped<T, Fut, F>(&self, py: Python<'_>, ctx: FsContext, f: F) -> T
    where
        T: Send,
        Fut: Future<Output = T>,
        F: Send + FnOnce() -> Fut,
    {
        py_detach_blocking(py, move || {
            self.rt
                .block_on(FS_CTX.scope(ctx, async move { f().await }))
        })
    }

    /// Spawn one filesystem future on this client runtime and return an asyncio.Future.
    ///
    /// Uses a lightweight event-loop callback instead of wrapping every call in
    /// pyo3-async-runtimes' extra task spawns and blocking-pool completion hops.
    fn spawn_asyncio_future<'py, Fut, T>(
        &self,
        py: Python<'py>,
        fut: Fut,
    ) -> PyResult<Bound<'py, PyAny>>
    where
        Fut: Future<Output = Result<T, ragfs::core::Error>> + Send + 'static,
        T: AsyncConvert,
    {
        let event_loop = pyo3_async_runtimes::get_running_loop(py)?;
        let py_future = event_loop.call_method0("create_future")?;
        let resolver = async_future_resolver(py)?;
        let event_loop = event_loop.unbind();
        let py_future = py_future.unbind();
        let result_future = py_future.clone_ref(py);

        self.rt.spawn(async move {
            let outcome = fut.await;
            finish_asyncio_future(event_loop, resolver, py_future, outcome);
        });

        Ok(result_future.into_bound(py))
    }

    /// Spawn one blocking-heavy filesystem future on the runtime's blocking pool.
    ///
    /// Local filesystem and filesystem PathLock providers perform synchronous OS
    /// calls inside async functions. Running those futures on Tokio worker
    /// threads starves the runtime scheduler under concurrency, while the
    /// blocking pool keeps them off the shared Python default executor.
    fn spawn_asyncio_blocking_future<'py, Fut, T>(
        &self,
        py: Python<'py>,
        fut: Fut,
    ) -> PyResult<Bound<'py, PyAny>>
    where
        Fut: Future<Output = Result<T, ragfs::core::Error>> + Send + 'static,
        T: AsyncConvert,
    {
        let event_loop = pyo3_async_runtimes::get_running_loop(py)?;
        let py_future = event_loop.call_method0("create_future")?;
        let resolver = async_future_resolver(py)?;
        let event_loop = event_loop.unbind();
        let py_future = py_future.unbind();
        let result_future = py_future.clone_ref(py);
        let handle = self.rt.handle().clone();
        let blocking_handle = handle.clone();
        let limit = async_blocking_io_limit();
        self.rt.spawn(async move {
            let Ok(permit) = limit.acquire_owned().await else {
                return;
            };
            let _ = blocking_handle.spawn_blocking(move || {
                let _permit = permit;
                let outcome = handle.block_on(fut);
                finish_asyncio_future(event_loop, resolver, py_future, outcome);
            });
        });

        Ok(result_future.into_bound(py))
    }

    /// Clone the PathLock manager shared by this binding client.
    fn clone_pathlock_manager(&self) -> Arc<PathLockManager> {
        self.pathlock_manager.clone()
    }
}

include!("client/constructor.rs");
include!("client/runtime.rs");
include!("client/git.rs");
include!("client/filesystem.rs");
include!("client/coordination.rs");
include!("client/observability.rs");
