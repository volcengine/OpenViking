//! PathLock scope partitioning shared by logical-path providers.

use super::resolver::LockPathResolver;
use super::types::{PathLockError, PathLockKind, PathLockResult};

/// Coordination scope derived from a normalized logical path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LockScope {
    /// Global exact roots ('/' and '/local'). Tree requests there span scopes.
    Global,
    /// System namespace under '/local/_system'.
    System,
    /// One account namespace under '/local/{account}'.
    Account(String),
    /// Paths outside '/local'; kept for direct ragfs callers and legacy rows.
    Default,
}

impl LockScope {
    /// Stable suffix used to build provider-specific coordination keys.
    pub(crate) fn key_suffix(&self) -> String {
        match self {
            LockScope::Global => "global".into(),
            LockScope::System => "scope:_system".into(),
            LockScope::Account(account) => format!("scope:account:{account}"),
            LockScope::Default => "default".into(),
        }
    }
}

/// Classify a normalized logical path into its coordination scope.
pub(crate) fn scope_for_path(path: &str) -> LockScope {
    if path == "/" || path == "/local" {
        return LockScope::Global;
    }
    let Some(rest) = path.strip_prefix("/local/") else {
        return LockScope::Default;
    };
    let first = rest.split('/').next().unwrap_or("");
    if first == "_system" {
        LockScope::System
    } else if first.is_empty() {
        LockScope::Default
    } else {
        LockScope::Account(first.to_string())
    }
}

/// Reject Tree requests whose descendants span multiple scopes.
pub(crate) fn validate_tree_scope(
    provider: &str,
    path: &str,
    kind: PathLockKind,
) -> PathLockResult<()> {
    if kind == PathLockKind::Tree && (path == "/" || path == "/local") {
        return Err(PathLockError::InvalidRequest(format!(
            "{provider} PathLock Tree lock at '{path}' spans multiple scopes; \
             use '/local/<account>' or '/local/_system' as the Tree root"
        )));
    }
    Ok(())
}

/// Return ancestors that belong to the same scope as the path, nearest parent first.
pub(crate) fn ancestors_within_scope(path: &str) -> Vec<String> {
    let scope = scope_for_path(path);
    LockPathResolver::ancestor_paths(path)
        .into_iter()
        .filter(|ancestor| scope_for_path(ancestor) == scope)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_paths_into_coordination_scopes() {
        for (path, expected) in [
            ("/", LockScope::Global),
            ("/local", LockScope::Global),
            ("/local/_system", LockScope::System),
            ("/local/_system/tasks/task.json", LockScope::System),
            ("/local/account-a", LockScope::Account("account-a".into())),
            (
                "/local/account-a/user/u1/memories/a.md",
                LockScope::Account("account-a".into()),
            ),
            ("/a", LockScope::Default),
            ("/a/b", LockScope::Default),
            ("/localx/a", LockScope::Default),
        ] {
            assert_eq!(scope_for_path(path), expected, "{path}");
        }
        assert_eq!(LockScope::Global.key_suffix(), "global");
        assert_eq!(LockScope::System.key_suffix(), "scope:_system");
        assert_eq!(
            LockScope::Account("account-a".into()).key_suffix(),
            "scope:account:account-a"
        );
        assert_eq!(LockScope::Default.key_suffix(), "default");
    }

    #[test]
    fn rejects_tree_requests_that_span_scopes() {
        for root in ["/", "/local"] {
            assert!(validate_tree_scope("cache", root, PathLockKind::Tree).is_err());
            assert!(validate_tree_scope("postgres", root, PathLockKind::Tree).is_err());
            validate_tree_scope("postgres", root, PathLockKind::Exact).unwrap();
        }
        for path in ["/local/account-a", "/local/_system", "/a"] {
            validate_tree_scope("postgres", path, PathLockKind::Tree).unwrap();
        }
    }

    #[test]
    fn limits_ancestor_checks_to_the_same_scope() {
        assert_eq!(
            ancestors_within_scope("/local/account-a/user/u1/memories/a.md"),
            vec![
                "/local/account-a/user/u1/memories".to_string(),
                "/local/account-a/user/u1".to_string(),
                "/local/account-a/user".to_string(),
                "/local/account-a".to_string(),
            ]
        );
        assert_eq!(
            ancestors_within_scope("/local/_system/tasks/a.json"),
            vec![
                "/local/_system/tasks".to_string(),
                "/local/_system".to_string(),
            ]
        );
        assert_eq!(
            ancestors_within_scope("/a/b/c"),
            vec!["/a/b".to_string(), "/a".to_string()]
        );
        assert!(ancestors_within_scope("/local/account-a").is_empty());
        assert!(ancestors_within_scope("/").is_empty());
        assert_eq!(ancestors_within_scope("/local"), vec!["/".to_string()]);
    }
}
