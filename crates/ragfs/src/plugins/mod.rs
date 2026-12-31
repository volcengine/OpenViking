//!
//! This module contains all built-in filesystem plugins.

pub mod localfs;
#[cfg(any(test, feature = "test-utils"))]
pub mod memfs;
pub mod queuefs;
#[cfg(feature = "s3")]
pub mod s3fs;
pub mod serverinfofs;

pub use localfs::{LocalFSPlugin, LocalFileSystem};
#[cfg(any(test, feature = "test-utils"))]
pub use memfs::{MemFSPlugin, MemFileSystem};
pub use queuefs::{QueueFSPlugin, QueueFileSystem};
#[cfg(feature = "s3")]
pub use s3fs::{S3FSPlugin, S3FileSystem};
pub use serverinfofs::{ServerInfoFSPlugin, ServerInfoFileSystem};
