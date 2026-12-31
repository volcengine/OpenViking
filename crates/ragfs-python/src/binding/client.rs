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
type AsyncCompletion = Box<dyn FnOnce() + Send>;
static ASYNC_COMPLETION_TX: OnceLock<std::sync::mpsc::Sender<AsyncCompletion>> = OnceLock::new();

/// Route Python future completions to one dedicated thread so acquiring the
/// GIL never blocks Tokio workers or the runtime blocking pool.
fn async_completion_sender() -> std::sync::mpsc::Sender<AsyncCompletion> {
    ASYNC_COMPLETION_TX
        .get_or_init(|| {
            let (sender, receiver) = std::sync::mpsc::channel::<AsyncCompletion>();
            let _ = std::thread::Builder::new()
                .name("pyagfs-future-resolver".to_string())
                .spawn(move || {
                    while let Ok(completion) = receiver.recv() {
                        let _ =
                            std::panic::catch_unwind(std::panic::AssertUnwindSafe(completion));
                    }
                });
            sender
        })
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

impl AsyncConvert for Vec<FileInfo> {
    fn convert(self, py: Python<'_>) -> PyResult<Py<PyAny>> {
        let list = PyList::empty(py);
        for entry in &self {
            list.append(file_info_to_py_dict(py, entry)?)?;
        }
        Ok(list.into())
    }
}

impl AsyncConvert for Vec<TreeEntry> {
    fn convert(self, py: Python<'_>) -> PyResult<Py<PyAny>> {
        let list = PyList::empty(py);
        for entry in &self {
            list.append(tree_entry_to_py_dict(py, entry)?)?;
        }
        Ok(list.into())
    }
}

impl AsyncConvert for GrepResult {
    fn convert(self, py: Python<'_>) -> PyResult<Py<PyAny>> {
        Ok(grep_result_to_py_dict(py, &self)?.into())
    }
}

impl AsyncConvert for ragfs::core::GrepFilesResult {
    fn convert(self, py: Python<'_>) -> PyResult<Py<PyAny>> {
        let dict = grep_result_to_py_dict(py, &self.result)?;
        dict.bind(py)
            .set_item("files_scanned", self.files_scanned)?;
        Ok(dict.into())
    }
}

impl AsyncConvert for GlobPage {
    fn convert(self, py: Python<'_>) -> PyResult<Py<PyAny>> {
        let value =
            serde_json::to_value(&self).map_err(|err| PyRuntimeError::new_err(err.to_string()))?;
        serde_json_to_py(py, &value)
    }
}

impl AsyncConvert for HashMap<String, bool> {
    fn convert(self, py: Python<'_>) -> PyResult<Py<PyAny>> {
        let dict = PyDict::new(py);
        for (key, value) in self {
            dict.set_item(key, value)?;
        }
        Ok(dict.into())
    }
}

fn finish_asyncio_future<T: AsyncConvert>(
    py: Python<'_>,
    event_loop: &Py<PyAny>,
    resolver: &Py<PyAny>,
    py_future: &Py<PyAny>,
    outcome: Result<T, ragfs::core::Error>,
) {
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
}

fn enqueue_asyncio_resolution<T: AsyncConvert>(
    event_loop: Py<PyAny>,
    resolver: Py<PyAny>,
    py_future: Py<PyAny>,
    outcome: Result<T, ragfs::core::Error>,
) {
    let completion: AsyncCompletion = Box::new(move || {
        let _ = Python::try_attach(|py| {
            finish_asyncio_future(py, &event_loop, &resolver, &py_future, outcome);
        });
    });
    let _ = async_completion_sender().send(completion);
}

fn enqueue_asyncio_failure(
    event_loop: Py<PyAny>,
    resolver: Py<PyAny>,
    py_future: Py<PyAny>,
    message: String,
) {
    let completion: AsyncCompletion = Box::new(move || {
        let _ = Python::try_attach(|py| {
            let value: Option<Py<PyAny>> = None;
            let error = Some(py_err_into_value(py, PyRuntimeError::new_err(message)));
            let _ = event_loop.bind(py).call_method1(
                "call_soon_threadsafe",
                (resolver.bind(py), py_future.bind(py), value, error),
            );
        });
    });
    let _ = async_completion_sender().send(completion);
}

struct PendingAsyncioFuture {
    event_loop: Option<Py<PyAny>>,
    resolver: Option<Py<PyAny>>,
    py_future: Option<Py<PyAny>>,
}

impl PendingAsyncioFuture {
    fn new(event_loop: Py<PyAny>, resolver: Py<PyAny>, py_future: Py<PyAny>) -> Self {
        Self {
            event_loop: Some(event_loop),
            resolver: Some(resolver),
            py_future: Some(py_future),
        }
    }

    fn take(&mut self) -> Option<(Py<PyAny>, Py<PyAny>, Py<PyAny>)> {
        Some((
            self.event_loop.take()?,
            self.resolver.take()?,
            self.py_future.take()?,
        ))
    }

    fn resolve<T: AsyncConvert>(mut self, outcome: Result<T, ragfs::core::Error>) {
        if let Some((event_loop, resolver, py_future)) = self.take() {
            enqueue_asyncio_resolution(event_loop, resolver, py_future, outcome);
        }
    }

    fn fail(mut self, message: String) {
        if let Some((event_loop, resolver, py_future)) = self.take() {
            enqueue_asyncio_failure(event_loop, resolver, py_future, message);
        }
    }
}

impl Drop for PendingAsyncioFuture {
    fn drop(&mut self) {
        if let Some((event_loop, resolver, py_future)) = self.take() {
            enqueue_asyncio_failure(
                event_loop,
                resolver,
                py_future,
                "async filesystem operation was cancelled".to_string(),
            );
        }
    }
}

struct CatchUnwind<F> {
    inner: std::pin::Pin<Box<F>>,
}

impl<F: std::future::Future> std::future::Future for CatchUnwind<F> {
    type Output = Result<F::Output, Box<dyn std::any::Any + Send>>;

    fn poll(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Self::Output> {
        let this = self.get_mut();
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            this.inner.as_mut().poll(cx)
        })) {
            Ok(std::task::Poll::Pending) => std::task::Poll::Pending,
            Ok(std::task::Poll::Ready(value)) => std::task::Poll::Ready(Ok(value)),
            Err(payload) => std::task::Poll::Ready(Err(payload)),
        }
    }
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
    /// The runtime task only hands completed results to a dedicated resolver
    /// thread; that thread acquires the GIL and wakes the asyncio Future. Panics
    /// and runtime shutdown settle the Python Future with an exception via a
    /// drop guard so callers never hang.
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
        let pending = PendingAsyncioFuture::new(event_loop, resolver, py_future);
        let caught = CatchUnwind {
            inner: Box::pin(fut),
        };

        self.rt.spawn(async move {
            match caught.await {
                Ok(outcome) => pending.resolve(outcome),
                Err(_) => pending.fail("async filesystem operation panicked".to_string()),
            }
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
