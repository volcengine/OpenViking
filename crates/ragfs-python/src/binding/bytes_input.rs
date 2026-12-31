/// Owns an immutable Python `bytes` object so its buffer can be used by
/// `bytes::Bytes` without copying.
struct PyBytesOwner {
    _owner: Py<PyBytes>,
    ptr: *const u8,
    len: usize,
}

impl PyBytesOwner {
    fn new(bytes: &Bound<'_, PyBytes>) -> Self {
        let buffer = bytes.as_bytes();
        Self {
            _owner: bytes.clone().unbind(),
            ptr: buffer.as_ptr(),
            len: buffer.len(),
        }
    }
}

impl AsRef<[u8]> for PyBytesOwner {
    fn as_ref(&self) -> &[u8] {
        // SAFETY: `_owner` keeps the immutable Python bytes object alive for the
        // entire lifetime of this value, and Python bytes never mutate.
        unsafe { std::slice::from_raw_parts(self.ptr, self.len) }
    }
}

// SAFETY: `_owner` is a strong reference to an immutable Python bytes object.
// The buffer address is stable across threads, and PyO3's `Py<T>` drop defers
// the decref when the current thread is not attached to Python.
unsafe impl Send for PyBytesOwner {}

/// Extract a write payload as `Bytes`, avoiding a copy for immutable Python bytes.
///
/// Mutable buffers such as `bytearray` and `memoryview` are copied at call time so
/// an async write observes a snapshot even if Python mutates the buffer before the
/// write completes.
fn extract_write_bytes(data: &Bound<'_, PyAny>) -> PyResult<bytes::Bytes> {
    if let Ok(bytes) = data.cast::<PyBytes>() {
        return Ok(bytes::Bytes::from_owner(PyBytesOwner::new(bytes)));
    }
    let copied: Vec<u8> = data.extract()?;
    Ok(bytes::Bytes::from(copied))
}
