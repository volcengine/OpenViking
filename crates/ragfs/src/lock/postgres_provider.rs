//! Cross-process PathLock storage using the same holder protocol as SQLite.
//!
//! Hot-path operations run as single-statement PL/pgSQL functions using
//! transaction-scoped hierarchical advisory locks per coordination scope. The
//! scope is derived from the logical path (account, system, global, or default)
//! and combined with the configured service name to form the storage namespace.
//! Exact locks take shared node locks on same-scope ancestors and an exclusive
//! point lock; Tree locks additionally take an exclusive node lock so only
//! overlapping subtrees conflict. This protects absent paths and subtree
//! predicates, not just existing rows. All cooperating writers must use this
//! provider and the same primary database.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use postgres::{Client, Config, IsolationLevel, Transaction};
use postgres_native_tls::MakeTlsConnector;
use serde_json::json;

use super::codec::LockTokenCodec;
use super::path::validate_normalized_logical_path as validate_path;
#[cfg(test)]
use super::provider::acquire_holder_records;
use super::provider::{
    descendant_bounds, AcquisitionChange, AtomicAcquisition, AtomicAcquisitionResult, HolderStore,
    PathLockHandleMode, PathLockProvider,
};
use super::scope::{ancestors_within_scope, scope_for_path, validate_tree_scope, LockScope};
use super::types::{
    HandoffRecoveryReason, LockHolder, LockToken, PathLockError, PathLockKind, PathLockRequest,
    PathLockResult,
};

/// Credentials are held in the private pool configuration, never Debug/log output.
pub struct PostgresPathLockProvider {
    pool: Arc<PostgresPool>,
    namespace: String,
    lock_expire_ns: u128,
}

struct PostgresPool {
    config: Config,
    idle: Mutex<Vec<Client>>,
    permits: Arc<tokio::sync::Semaphore>,
}

impl PostgresPool {
    fn new(config: Config, initial: Client) -> Self {
        Self {
            config,
            idle: Mutex::new(vec![initial]),
            permits: Arc::new(tokio::sync::Semaphore::new(POOL_SIZE)),
        }
    }
}

impl Drop for PostgresPool {
    fn drop(&mut self) {
        // postgres::Client drives its private runtime during Drop. Move idle
        // connections to a plain thread so the async caller never drives it.
        let idle = match self.idle.lock() {
            Ok(mut idle) => std::mem::take(&mut *idle),
            Err(_) => Vec::new(),
        };
        std::thread::spawn(move || drop(idle));
    }
}

// Bound network establishment and PostgreSQL waits independently of logical lock wait.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const POOL_SIZE: usize = 4;
const PROTOCOL_MARKER: &str = "ov-pathlock-protocol:3";
/// Applied once per pooled connection; every statement inherits these bounds.
const SESSION_SETTINGS: &str = "SET statement_timeout = '5s'; SET lock_timeout = '1s';
     SET synchronous_commit = on";
/// Transaction-local variant kept for schema setup helpers and tests.
const SET_TIMEOUTS: &str = "SET LOCAL statement_timeout = '5s'; SET LOCAL lock_timeout = '1s';
     SET LOCAL synchronous_commit = on";

/// Function signatures, return types, and volatility expected in the schema.
const PROTOCOL_FUNCTIONS: &[(&str, &str, &str)] = &[
    ("ov_pathlock_parse(text)", "jsonb", "i"),
    ("ov_pathlock_live_kind(jsonb,numeric)", "text", "i"),
    ("ov_pathlock_encode_v2(text,jsonb)", "text", "i"),
    ("ov_pathlock_lock_paths(text,text[])", "void", "v"),
    (
        "ov_pathlock_acquire(text,jsonb,text[],text,text,text,text,text)",
        "jsonb",
        "v",
    ),
    (
        "ov_pathlock_mutate(text,text[],text[],text,text,text,text,boolean)",
        "jsonb",
        "v",
    ),
];

#[derive(Clone, Copy)]
enum PostgresLockMode {
    Exact,
    Tree,
    Release,
}

impl PostgresLockMode {
    fn from_kind(kind: PathLockKind) -> Self {
        match kind {
            PathLockKind::Exact => Self::Exact,
            PathLockKind::Tree => Self::Tree,
        }
    }
}

/// Build advisory lock entries in the global order every caller must follow:
/// node locks sorted by path, then point locks sorted by path. Same-path
/// exclusive requests upgrade shared node locks instead of duplicating them.
fn build_lock_entries<'a>(
    entries: impl IntoIterator<Item = (&'a str, PostgresLockMode)>,
) -> Vec<String> {
    let mut nodes: BTreeMap<String, bool> = BTreeMap::new();
    let mut points: BTreeSet<String> = BTreeSet::new();
    for (path, mode) in entries {
        points.insert(path.to_owned());
        if matches!(mode, PostgresLockMode::Release) {
            continue;
        }
        if matches!(mode, PostgresLockMode::Tree) {
            nodes
                .entry(path.to_owned())
                .and_modify(|exclusive| *exclusive = true)
                .or_insert(true);
        }
        for ancestor in ancestors_within_scope(path) {
            nodes.entry(ancestor).or_insert(false);
        }
    }
    let mut locks = Vec::with_capacity(nodes.len() + points.len());
    for (path, exclusive) in nodes {
        locks.push(format!("{}{}", if exclusive { 'X' } else { 'S' }, path));
    }
    for path in points {
        locks.push(format!("P{path}"));
    }
    locks
}

const INITIALIZE_SCHEMA: &str = r#"
DO $prefix$
BEGIN
    -- convert_to(text, 'UTF8') is deterministic in a UTF8 database. Never
    -- claim immutability for textsend(), which follows client_encoding.
    IF current_setting('server_encoding') <> 'UTF8' THEN
        RAISE EXCEPTION 'PostgreSQL PathLock requires UTF8 server encoding';
    END IF;
    IF to_regprocedure('public.path_prefix_2048(text)') IS NULL THEN
        EXECUTE $function$
            CREATE FUNCTION public.path_prefix_2048(text) RETURNS bytea
            LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
            AS 'SELECT pg_catalog.substring(pg_catalog.convert_to($1, ''UTF8''), 1, 2048)'
        $function$;
    END IF;
END $prefix$;
CREATE TABLE IF NOT EXISTS public.ov_pathlock_tokens (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    namespace TEXT COLLATE "C" NOT NULL,
    path TEXT COLLATE "C" NOT NULL,
    owner TEXT NOT NULL,
    time_ns TEXT COLLATE "C" NOT NULL CHECK(length(time_ns)=39),
    token TEXT NOT NULL
);
DO $migration$
DECLARE
    key_name text;
    key_columns text[];
BEGIN
    SELECT c.conname, array_agg(a.attname::text ORDER BY k.ordinality)
      INTO key_name, key_columns
      FROM pg_constraint c
      CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY k(attnum, ordinality)
      JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.attnum
      WHERE c.conrelid='public.ov_pathlock_tokens'::regclass AND c.contype='p'
      GROUP BY c.conname;
    IF key_columns = ARRAY['namespace','path'] THEN
        ALTER TABLE public.ov_pathlock_tokens
            ADD COLUMN id UUID NOT NULL DEFAULT gen_random_uuid();
        EXECUTE format('ALTER TABLE public.ov_pathlock_tokens DROP CONSTRAINT %I', key_name);
        ALTER TABLE public.ov_pathlock_tokens ADD PRIMARY KEY(id);
        DROP INDEX IF EXISTS public.ov_pathlock_expiry;
    ELSIF key_columns IS DISTINCT FROM ARRAY['id'] THEN
        RAISE EXCEPTION 'Unsupported PostgreSQL PathLock schema';
    END IF;
END $migration$;
CREATE INDEX IF NOT EXISTS ov_pathlock_lookup
    ON public.ov_pathlock_tokens(md5(namespace),md5(path));
CREATE INDEX IF NOT EXISTS ov_pathlock_expiry
    ON public.ov_pathlock_tokens(md5(namespace),time_ns);
CREATE INDEX IF NOT EXISTS ov_pathlock_subtree_prefix_2048
    ON public.ov_pathlock_tokens(md5(namespace),public.path_prefix_2048(path));


-- helpers
CREATE OR REPLACE FUNCTION public.ov_pathlock_parse(p_token text)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE STRICT PARALLEL SAFE
AS $pathlock$
-- ov-pathlock-protocol:3
DECLARE
    v_body text;
    v_owner text;
    v_refs text;
    v_item text;
    v_id text;
    v_kind text;
    v_time_text text;
    v_time numeric;
    v_holders jsonb := '[]'::jsonb;
    v_max_time numeric;
    v_type text;
BEGIN
    IF pg_catalog.left(p_token, 3) = 'v2|' THEN
        v_body := pg_catalog.substr(p_token, 4);
        v_owner := pg_catalog.split_part(v_body, '|', 1);
        v_refs := pg_catalog.split_part(v_body, '|', 2);
        IF v_owner = '' OR v_refs = '' OR pg_catalog.split_part(v_body, '|', 3) <> '' THEN
            RAISE EXCEPTION 'invalid PostgreSQL PathLock token';
        END IF;
        FOREACH v_item IN ARRAY pg_catalog.string_to_array(v_refs, ',') LOOP
            v_id := pg_catalog.split_part(v_item, ':', 1);
            v_kind := pg_catalog.split_part(v_item, ':', 2);
            v_time_text := pg_catalog.split_part(v_item, ':', 3);
            IF v_id = '' OR v_kind NOT IN ('E', 'T') OR v_time_text = ''
               OR pg_catalog.split_part(v_item, ':', 4) <> ''
               OR v_time_text !~ '^[0-9]+$' THEN
                RAISE EXCEPTION 'invalid PostgreSQL PathLock token';
            END IF;
            v_time := v_time_text::numeric;
            v_holders := v_holders || pg_catalog.jsonb_build_array(
                pg_catalog.jsonb_build_object('id', v_id, 'kind', v_kind, 'time', v_time));
        END LOOP;
        SELECT pg_catalog.max((elem->>'time')::numeric),
               CASE WHEN pg_catalog.bool_or(elem->>'kind' = 'T') THEN 'T' ELSE 'E' END
          INTO v_max_time, v_type
          FROM pg_catalog.jsonb_array_elements(v_holders) AS h(elem);
        RETURN pg_catalog.jsonb_build_object(
            'owner', v_owner, 'time', v_max_time, 'type', v_type, 'holders', v_holders);
    END IF;
    v_owner := pg_catalog.split_part(p_token, ':', 1);
    v_time_text := pg_catalog.split_part(p_token, ':', 2);
    v_type := pg_catalog.split_part(p_token, ':', 3);
    IF v_owner = '' OR v_time_text = '' OR v_time_text !~ '^[0-9]+$'
       OR v_type NOT IN ('E', 'T') OR pg_catalog.split_part(p_token, ':', 4) <> '' THEN
        RAISE EXCEPTION 'invalid PostgreSQL PathLock token';
    END IF;
    RETURN pg_catalog.jsonb_build_object(
        'owner', v_owner, 'time', v_time_text::numeric, 'type', v_type, 'holders', '[]'::jsonb);
END;
$pathlock$;

CREATE OR REPLACE FUNCTION public.ov_pathlock_live_kind(p_parsed jsonb, p_stale numeric)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE STRICT PARALLEL SAFE
AS $pathlock$
-- ov-pathlock-protocol:3
DECLARE
    v_holders jsonb := p_parsed->'holders';
    v_kind text;
BEGIN
    IF pg_catalog.jsonb_array_length(v_holders) = 0 THEN
        IF (p_parsed->>'time')::numeric >= p_stale THEN
            RETURN p_parsed->>'type';
        END IF;
        RETURN NULL;
    END IF;
    SELECT CASE WHEN pg_catalog.bool_or(elem->>'kind' = 'T') THEN 'T' ELSE 'E' END
      INTO v_kind
      FROM pg_catalog.jsonb_array_elements(v_holders) AS h(elem)
     WHERE (elem->>'time')::numeric >= p_stale
    HAVING pg_catalog.count(*) > 0;
    RETURN v_kind;
END;
$pathlock$;

CREATE OR REPLACE FUNCTION public.ov_pathlock_encode_v2(p_owner text, p_holders jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE STRICT PARALLEL SAFE
AS $pathlock$
-- ov-pathlock-protocol:3
DECLARE
    v_refs text;
BEGIN
    SELECT pg_catalog.string_agg(
               (elem->>'id') || ':' || (elem->>'kind') || ':' || (elem->>'time'),
               ',' ORDER BY (elem->>'id') COLLATE "C")
      INTO v_refs
      FROM pg_catalog.jsonb_array_elements(p_holders) AS h(elem);
    RETURN 'v2|' || p_owner || '|' || v_refs;
END;
$pathlock$;

CREATE OR REPLACE FUNCTION public.ov_pathlock_lock_paths(
    p_namespace text,
    p_locks text[]
)
RETURNS void
LANGUAGE plpgsql
AS $pathlock$
-- ov-pathlock-protocol:3
DECLARE
    v_entry text;
    v_path text;
BEGIN
    IF p_locks IS NULL THEN
        RETURN;
    END IF;
    FOREACH v_entry IN ARRAY p_locks LOOP
        v_path := p_namespace || pg_catalog.chr(31) || pg_catalog.substr(v_entry, 2);
        IF pg_catalog.left(v_entry, 1) = 'S' THEN
            PERFORM pg_catalog.pg_advisory_xact_lock_shared(
                187003453, pg_catalog.hashtext(v_path));
        ELSIF pg_catalog.left(v_entry, 1) = 'X' THEN
            PERFORM pg_catalog.pg_advisory_xact_lock(
                187003453, pg_catalog.hashtext(v_path));
        ELSIF pg_catalog.left(v_entry, 1) = 'P' THEN
            PERFORM pg_catalog.pg_advisory_xact_lock(
                187003454, pg_catalog.hashtext(v_path));
        ELSE
            RAISE EXCEPTION 'invalid PostgreSQL PathLock lock entry';
        END IF;
    END LOOP;
END;
$pathlock$;

CREATE OR REPLACE FUNCTION public.ov_pathlock_acquire(
    p_namespace text,
    p_requests jsonb,
    p_locks text[],
    p_owner text,
    p_holder text,
    p_now text,
    p_stale text,
    p_source text
)
RETURNS jsonb
LANGUAGE plpgsql
AS $pathlock$
-- ov-pathlock-protocol:3
DECLARE
    v_db_now numeric;
    v_stale numeric;
    v_stale_text text;
    v_req jsonb;
    v_path text;
    v_kind text;
    v_token_text text;
    v_parsed jsonb;
    v_source_kind text;
    v_row record;
    v_desc record;
    v_lower text;
    v_upper text;
    v_previous_text text;
    v_previous jsonb;
    v_holders jsonb;
    v_new_holders jsonb;
    v_replacement_text text;
    v_replacement_time numeric;
    v_acquisitions jsonb := '[]'::jsonb;
    v_stale_removed bigint := 0;
    v_count bigint;
BEGIN
    PERFORM public.ov_pathlock_lock_paths(p_namespace, p_locks);
    v_db_now := pg_catalog.floor(EXTRACT(EPOCH FROM pg_catalog.clock_timestamp()) * 1000000000);
    v_stale := GREATEST(
        0::numeric,
        v_db_now - GREATEST(0::numeric, p_now::numeric - p_stale::numeric));
    v_stale_text := pg_catalog.lpad(pg_catalog.trim_scale(v_stale)::text, 39, '0');

    IF p_source IS NOT NULL THEN
        FOR v_req IN SELECT elem FROM pg_catalog.jsonb_array_elements(p_requests) AS t(elem) LOOP
            v_path := v_req->>'path';
            v_kind := v_req->>'kind';
            SELECT token INTO v_token_text
              FROM public.ov_pathlock_tokens AS t
             WHERE md5(t.namespace) = md5(p_namespace) AND t.namespace = p_namespace
               AND md5(t.path) = md5(v_path) AND t.path = v_path;
            IF NOT FOUND THEN
                RETURN pg_catalog.jsonb_build_object('status', 'handoff_recovery');
            END IF;
            v_parsed := public.ov_pathlock_parse(v_token_text);
            IF v_parsed->>'owner' <> p_owner THEN
                RETURN pg_catalog.jsonb_build_object('status', 'handoff_recovery');
            END IF;
            SELECT elem->>'kind' INTO v_source_kind
              FROM pg_catalog.jsonb_array_elements(v_parsed->'holders') AS h(elem)
             WHERE elem->>'id' = p_source AND (elem->>'time')::numeric >= v_stale
             LIMIT 1;
            IF NOT FOUND THEN
                RETURN pg_catalog.jsonb_build_object('status', 'handoff_recovery');
            END IF;
            IF v_source_kind <> v_kind THEN
                RETURN pg_catalog.jsonb_build_object(
                    'status', 'invalid_request',
                    'message', 'handoff kind does not match holder');
            END IF;
        END LOOP;
    END IF;

    FOR v_req IN SELECT elem FROM pg_catalog.jsonb_array_elements(p_requests) AS t(elem) LOOP
        v_path := v_req->>'path';
        v_kind := v_req->>'kind';
        SELECT token INTO v_token_text
          FROM public.ov_pathlock_tokens AS t
         WHERE md5(t.namespace) = md5(p_namespace) AND t.namespace = p_namespace
           AND md5(t.path) = md5(v_path) AND t.path = v_path;
        IF FOUND THEN
            v_parsed := public.ov_pathlock_parse(v_token_text);
            IF v_parsed->>'owner' <> p_owner
               AND public.ov_pathlock_live_kind(v_parsed, v_stale) IS NOT NULL THEN
                RETURN pg_catalog.jsonb_build_object(
                    'status', 'conflict',
                    'lock_path', v_path,
                    'owner', v_parsed->>'owner',
                    'kind', v_parsed->>'type');
            END IF;
        END IF;
        FOR v_row IN
            SELECT t.path, t.token
              FROM pg_catalog.jsonb_array_elements_text(v_req->'ancestors')
                   WITH ORDINALITY AS a(ancestor, ord)
              JOIN public.ov_pathlock_tokens AS t
                ON md5(t.namespace) = md5(p_namespace)
               AND t.namespace = p_namespace
               AND md5(t.path) = md5(a.ancestor)
               AND t.path = a.ancestor
             ORDER BY a.ord
        LOOP
            v_parsed := public.ov_pathlock_parse(v_row.token);
            IF v_parsed->>'owner' <> p_owner
               AND public.ov_pathlock_live_kind(v_parsed, v_stale) = 'T' THEN
                RETURN pg_catalog.jsonb_build_object(
                    'status', 'conflict',
                    'lock_path', v_row.path,
                    'owner', v_parsed->>'owner',
                    'kind', v_parsed->>'type');
            END IF;
        END LOOP;
        IF v_kind = 'T' THEN
            IF v_path = '/' THEN
                v_lower := '/';
                v_upper := '0';
            ELSE
                v_lower := v_path || '/';
                v_upper := v_path || '0';
            END IF;
            SELECT t.path, t.token INTO v_desc
              FROM public.ov_pathlock_tokens AS t
             WHERE md5(t.namespace) = md5(p_namespace)
               AND t.namespace = p_namespace
               AND public.path_prefix_2048(t.path) >= public.path_prefix_2048(v_lower)
               AND public.path_prefix_2048(t.path) <= public.path_prefix_2048(v_upper)
               AND t.path >= v_lower COLLATE "C"
               AND t.path < v_upper COLLATE "C"
               AND t.path <> v_path
               AND t.owner <> p_owner
               AND t.time_ns >= v_stale_text
             LIMIT 1;
            IF FOUND THEN
                v_parsed := public.ov_pathlock_parse(v_desc.token);
                RETURN pg_catalog.jsonb_build_object(
                    'status', 'conflict',
                    'lock_path', v_desc.path,
                    'owner', v_parsed->>'owner',
                    'kind', v_parsed->>'type');
            END IF;
        END IF;
    END LOOP;

    FOR v_req IN SELECT elem FROM pg_catalog.jsonb_array_elements(p_requests) AS t(elem) LOOP
        v_path := v_req->>'path';
        v_kind := v_req->>'kind';
        IF v_kind = 'T' THEN
            IF v_path = '/' THEN
                v_lower := '/';
                v_upper := '0';
            ELSE
                v_lower := v_path || '/';
                v_upper := v_path || '0';
            END IF;
            DELETE FROM public.ov_pathlock_tokens AS t
             WHERE md5(t.namespace) = md5(p_namespace)
               AND t.namespace = p_namespace
               AND t.owner <> p_owner
               AND t.time_ns < v_stale_text
               AND ((md5(t.path) = md5(v_path) AND t.path = v_path)
                    OR (public.path_prefix_2048(t.path) >= public.path_prefix_2048(v_lower)
                        AND public.path_prefix_2048(t.path) <= public.path_prefix_2048(v_upper)
                        AND t.path >= v_lower COLLATE "C"
                        AND t.path < v_upper COLLATE "C"
                        AND t.path <> v_path));
            GET DIAGNOSTICS v_count = ROW_COUNT;
            v_stale_removed := v_stale_removed + v_count;
        ELSE
            DELETE FROM public.ov_pathlock_tokens AS t
             WHERE md5(t.namespace) = md5(p_namespace)
               AND t.namespace = p_namespace
               AND md5(t.path) = md5(v_path)
               AND t.path = v_path
               AND t.owner <> p_owner
               AND t.time_ns < v_stale_text;
            GET DIAGNOSTICS v_count = ROW_COUNT;
            v_stale_removed := v_stale_removed + v_count;
        END IF;
        FOR v_row IN
            SELECT a.ancestor
              FROM pg_catalog.jsonb_array_elements_text(v_req->'ancestors')
                   WITH ORDINALITY AS a(ancestor, ord)
             ORDER BY a.ord
        LOOP
            DELETE FROM public.ov_pathlock_tokens AS t
             WHERE md5(t.namespace) = md5(p_namespace)
               AND t.namespace = p_namespace
               AND md5(t.path) = md5(v_row.ancestor)
               AND t.path = v_row.ancestor
               AND t.owner <> p_owner
               AND t.time_ns < v_stale_text;
            GET DIAGNOSTICS v_count = ROW_COUNT;
            v_stale_removed := v_stale_removed + v_count;
        END LOOP;
        v_previous_text := NULL;
        SELECT token INTO v_previous_text
          FROM public.ov_pathlock_tokens AS t
         WHERE md5(t.namespace) = md5(p_namespace)
           AND t.namespace = p_namespace
           AND md5(t.path) = md5(v_path)
           AND t.path = v_path;
        IF FOUND THEN
            v_previous := public.ov_pathlock_parse(v_previous_text);
            IF v_previous->>'owner' = p_owner THEN
                v_holders := v_previous->'holders';
                IF pg_catalog.jsonb_array_length(v_holders) = 0
                   AND (v_previous->>'time')::numeric >= v_stale THEN
                    v_holders := v_holders || pg_catalog.jsonb_build_array(
                        pg_catalog.jsonb_build_object(
                            'id', 'legacy',
                            'kind', v_previous->>'type',
                            'time', (v_previous->>'time')::numeric));
                END IF;
                SELECT COALESCE(pg_catalog.jsonb_agg(elem ORDER BY (elem->>'id') COLLATE "C"), '[]'::jsonb)
                  INTO v_new_holders
                  FROM pg_catalog.jsonb_array_elements(v_holders) AS h(elem)
                 WHERE (elem->>'time')::numeric >= v_stale
                   AND (p_source IS NULL OR elem->>'id' <> p_source);
                v_new_holders := v_new_holders || pg_catalog.jsonb_build_array(
                    pg_catalog.jsonb_build_object('id', p_holder, 'kind', v_kind, 'time', v_db_now));
            ELSE
                v_new_holders := pg_catalog.jsonb_build_array(
                    pg_catalog.jsonb_build_object('id', p_holder, 'kind', v_kind, 'time', v_db_now));
            END IF;
        ELSE
            v_previous_text := NULL;
            v_new_holders := pg_catalog.jsonb_build_array(
                pg_catalog.jsonb_build_object('id', p_holder, 'kind', v_kind, 'time', v_db_now));
        END IF;
        SELECT pg_catalog.max((elem->>'time')::numeric) INTO v_replacement_time
          FROM pg_catalog.jsonb_array_elements(v_new_holders) AS h(elem);
        v_replacement_text := public.ov_pathlock_encode_v2(p_owner, v_new_holders);
        UPDATE public.ov_pathlock_tokens AS t
           SET owner = p_owner,
               time_ns = pg_catalog.lpad(pg_catalog.trim_scale(v_replacement_time)::text, 39, '0'),
               token = v_replacement_text
         WHERE md5(t.namespace) = md5(p_namespace)
           AND t.namespace = p_namespace
           AND md5(t.path) = md5(v_path)
           AND t.path = v_path;
        IF NOT FOUND THEN
            INSERT INTO public.ov_pathlock_tokens(namespace, path, owner, time_ns, token)
            VALUES (p_namespace, v_path, p_owner,
                    pg_catalog.lpad(pg_catalog.trim_scale(v_replacement_time)::text, 39, '0'),
                    v_replacement_text);
        END IF;
        v_acquisitions := v_acquisitions || pg_catalog.jsonb_build_array(
            pg_catalog.jsonb_build_object(
                'path', v_path,
                'previous', v_previous_text,
                'replacement', v_replacement_text));
    END LOOP;

    RETURN pg_catalog.jsonb_build_object(
        'status', 'ok',
        'stale_removed', v_stale_removed,
        'acquisitions', v_acquisitions);
END;
$pathlock$;

CREATE OR REPLACE FUNCTION public.ov_pathlock_mutate(
    p_namespace text,
    p_paths text[],
    p_locks text[],
    p_owner text,
    p_holder text,
    p_now text,
    p_stale text,
    p_release boolean
)
RETURNS jsonb
LANGUAGE plpgsql
AS $pathlock$
-- ov-pathlock-protocol:3
DECLARE
    v_db_now numeric;
    v_stale numeric;
    v_path text;
    v_token_text text;
    v_parsed jsonb;
    v_holder jsonb;
    v_new_holders jsonb;
    v_new_time numeric;
    v_new_token text;
    v_results jsonb := '[]'::jsonb;
    v_changed boolean;
BEGIN
    PERFORM public.ov_pathlock_lock_paths(p_namespace, p_locks);
    v_db_now := pg_catalog.floor(EXTRACT(EPOCH FROM pg_catalog.clock_timestamp()) * 1000000000);
    v_stale := GREATEST(
        0::numeric,
        v_db_now - GREATEST(0::numeric, p_now::numeric - p_stale::numeric));
    IF p_paths IS NULL OR pg_catalog.array_length(p_paths, 1) IS NULL THEN
        RETURN v_results;
    END IF;
    FOREACH v_path IN ARRAY p_paths LOOP
        v_changed := false;
        v_holder := NULL;
        SELECT token INTO v_token_text
          FROM public.ov_pathlock_tokens AS t
         WHERE md5(t.namespace) = md5(p_namespace)
           AND t.namespace = p_namespace
           AND md5(t.path) = md5(v_path)
           AND t.path = v_path;
        IF FOUND THEN
            v_parsed := public.ov_pathlock_parse(v_token_text);
            IF v_parsed->>'owner' = p_owner THEN
                SELECT elem INTO v_holder
                  FROM pg_catalog.jsonb_array_elements(v_parsed->'holders') AS h(elem)
                 WHERE elem->>'id' = p_holder
                 LIMIT 1;
                IF v_holder IS NOT NULL
                   AND (p_release OR (v_holder->>'time')::numeric >= v_stale) THEN
                    IF p_release THEN
                        SELECT COALESCE(pg_catalog.jsonb_agg(elem ORDER BY (elem->>'id') COLLATE "C"), '[]'::jsonb)
                          INTO v_new_holders
                          FROM pg_catalog.jsonb_array_elements(v_parsed->'holders') AS h(elem)
                         WHERE elem->>'id' <> p_holder
                           AND (elem->>'time')::numeric >= v_stale;
                    ELSE
                        SELECT COALESCE(pg_catalog.jsonb_agg(
                                   CASE WHEN elem->>'id' = p_holder THEN
                                       pg_catalog.jsonb_build_object(
                                           'id', elem->>'id', 'kind', elem->>'kind', 'time', v_db_now)
                                   ELSE elem END
                                   ORDER BY (elem->>'id') COLLATE "C"), '[]'::jsonb)
                          INTO v_new_holders
                          FROM pg_catalog.jsonb_array_elements(v_parsed->'holders') AS h(elem)
                         WHERE elem->>'id' = p_holder
                            OR (elem->>'time')::numeric >= v_stale;
                    END IF;
                    IF pg_catalog.jsonb_array_length(v_new_holders) = 0 THEN
                        DELETE FROM public.ov_pathlock_tokens AS t
                         WHERE md5(t.namespace) = md5(p_namespace)
                           AND t.namespace = p_namespace
                           AND md5(t.path) = md5(v_path)
                           AND t.path = v_path;
                    ELSE
                        SELECT pg_catalog.max((elem->>'time')::numeric) INTO v_new_time
                          FROM pg_catalog.jsonb_array_elements(v_new_holders) AS h(elem);
                        v_new_token := public.ov_pathlock_encode_v2(p_owner, v_new_holders);
                        UPDATE public.ov_pathlock_tokens AS t
                           SET owner = p_owner,
                               time_ns = pg_catalog.lpad(
                                   pg_catalog.trim_scale(v_new_time)::text, 39, '0'),
                               token = v_new_token
                         WHERE md5(t.namespace) = md5(p_namespace)
                           AND t.namespace = p_namespace
                           AND md5(t.path) = md5(v_path)
                           AND t.path = v_path;
                    END IF;
                    v_changed := true;
                END IF;
            END IF;
        END IF;
        v_results := v_results || pg_catalog.jsonb_build_array(v_changed);
    END LOOP;
    RETURN v_results;
END;
$pathlock$;
"#;

#[derive(Debug, PartialEq, Eq)]
enum SchemaState {
    Ready,
    NeedsInitialization,
}

fn incompatible_schema() -> PathLockError {
    PathLockError::Io(
        "Incompatible PostgreSQL PathLock schema; ask the migration role to repair it".into(),
    )
}

/// Inspect catalogs without executing DDL. A pre-provisioned runtime role does
/// not own the table, even when it has every privilege needed for lock operations.
fn inspect_schema(tx: &mut Transaction<'_>) -> PathLockResult<SchemaState> {
    if tx
        .query_one("SELECT current_setting('server_encoding')", &[])
        .map_err(db_error)?
        .get::<_, String>(0)
        != "UTF8"
    {
        return Err(PathLockError::Io(
            "PostgreSQL PathLock requires UTF8 server encoding".into(),
        ));
    }
    let table = tx
        .query_opt(
            "SELECT c.oid, c.relkind::text FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
             WHERE n.nspname='public' AND c.relname='ov_pathlock_tokens'",
            &[],
        )
        .map_err(db_error)?;
    let Some(table) = table else {
        return Ok(SchemaState::NeedsInitialization);
    };
    if table.get::<_, String>(1) != "r" {
        return Err(incompatible_schema());
    }
    let table_oid: u32 = table.get(0);
    let columns = tx
        .query(
            "SELECT a.attname::text, a.atttypid::regtype::text, a.attnotnull,
                    co.collname::text, pg_catalog.pg_get_expr(d.adbin,d.adrelid)
             FROM pg_catalog.pg_attribute a
             LEFT JOIN pg_catalog.pg_collation co ON co.oid=a.attcollation
             LEFT JOIN pg_catalog.pg_attrdef d
               ON d.adrelid=a.attrelid AND d.adnum=a.attnum
             WHERE a.attrelid=$1 AND a.attnum>0 AND NOT a.attisdropped",
            &[&table_oid],
        )
        .map_err(db_error)?;
    for name in ["namespace", "path", "owner", "time_ns", "token"] {
        let Some(column) = columns.iter().find(|row| row.get::<_, String>(0) == name) else {
            return Err(incompatible_schema());
        };
        if column.get::<_, String>(1) != "text"
            || !column.get::<_, bool>(2)
            || (matches!(name, "namespace" | "path" | "time_ns")
                && column.get::<_, Option<String>>(3).as_deref() != Some("C"))
        {
            return Err(incompatible_schema());
        }
    }
    let primary_key = tx
        .query_opt(
            "SELECT ARRAY(
                 SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(num,ord)
                 JOIN pg_catalog.pg_attribute a
                   ON a.attrelid=c.conrelid AND a.attnum=k.num ORDER BY k.ord)
             FROM pg_catalog.pg_constraint c WHERE c.conrelid=$1 AND c.contype='p'",
            &[&table_oid],
        )
        .map_err(db_error)?
        .map(|row| row.get::<_, Vec<String>>(0));
    let id = columns.iter().find(|row| row.get::<_, String>(0) == "id");
    let legacy = primary_key.as_deref() == Some(&["namespace".into(), "path".into()]);
    if legacy {
        if id.is_some() {
            return Err(incompatible_schema());
        }
    } else if primary_key.as_deref() != Some(&["id".into()])
        || !id.is_some_and(|row| {
            row.get::<_, String>(1) == "uuid"
                && row.get::<_, bool>(2)
                && row.get::<_, Option<String>>(4).as_deref() == Some("gen_random_uuid()")
        })
    {
        return Err(incompatible_schema());
    }

    let mut needs_initialization = legacy;
    let function = tx
        .query_opt(
            "SELECT p.prorettype='bytea'::regtype, l.lanname::text,
                    p.provolatile::text, p.proisstrict, p.proparallel::text,
                    p.prosrc, p.prosecdef, p.proconfig IS NULL, p.prokind::text
             FROM pg_catalog.pg_proc p
             JOIN pg_catalog.pg_language l ON l.oid=p.prolang
             WHERE p.oid=to_regprocedure('public.path_prefix_2048(text)')",
            &[],
        )
        .map_err(db_error)?;
    if let Some(function) = function {
        let body = function
            .get::<_, String>(5)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_ascii_lowercase();
        if !function.get::<_, bool>(0)
            || function.get::<_, String>(1) != "sql"
            || function.get::<_, String>(2) != "i"
            || !function.get::<_, bool>(3)
            || function.get::<_, String>(4) != "s"
            || body != "select pg_catalog.substring(pg_catalog.convert_to($1, 'utf8'), 1, 2048)"
            || function.get::<_, bool>(6)
            || !function.get::<_, bool>(7)
            || function.get::<_, String>(8) != "f"
        {
            return Err(incompatible_schema());
        }
    } else {
        needs_initialization = true;
    }

    for (name, second_key) in [
        ("ov_pathlock_lookup", "md5(path)"),
        ("ov_pathlock_expiry", "time_ns"),
        ("ov_pathlock_subtree_prefix_2048", "path_prefix_2048(path)"),
    ] {
        let index = tx
            .query_opt(
                "SELECT i.indrelid=$1, i.indisvalid AND i.indisready AND i.indislive,
                        NOT i.indisunique AND i.indnkeyatts=2 AND i.indnatts=2
                          AND i.indpred IS NULL, am.amname::text,
                        pg_catalog.pg_get_indexdef(i.indexrelid,1,true),
                        pg_catalog.pg_get_indexdef(i.indexrelid,2,true)
                 FROM pg_catalog.pg_class c
                 JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
                 LEFT JOIN pg_catalog.pg_index i ON i.indexrelid=c.oid
                 LEFT JOIN pg_catalog.pg_am am ON am.oid=c.relam
                 WHERE n.nspname='public' AND c.relname=$2",
                &[&table_oid, &name],
            )
            .map_err(db_error)?;
        if let Some(index) = index {
            // The legacy expiry index is deliberately replaced during migration.
            if legacy && name == "ov_pathlock_expiry" {
                continue;
            }
            if index.get::<_, Option<bool>>(0) != Some(true)
                || index.get::<_, Option<bool>>(1) != Some(true)
                || index.get::<_, Option<bool>>(2) != Some(true)
                || index.get::<_, Option<String>>(3).as_deref() != Some("btree")
                || index.get::<_, Option<String>>(4).as_deref() != Some("md5(namespace)")
                || index.get::<_, Option<String>>(5).as_deref() != Some(second_key)
            {
                return Err(incompatible_schema());
            }
        } else {
            needs_initialization = true;
        }
    }

    for &(signature, return_type, volatility) in PROTOCOL_FUNCTIONS {
        let name = format!("public.{signature}");
        let return_type = return_type.to_string();
        let marker = format!("%{PROTOCOL_MARKER}%");
        let function = tx
            .query_opt(
                "SELECT p.prorettype::regtype::text, l.lanname::text,
                        p.provolatile::text, p.prosecdef, p.proconfig IS NULL,
                        p.prosrc LIKE $2
                 FROM pg_catalog.pg_proc p
                 JOIN pg_catalog.pg_language l ON l.oid=p.prolang
                 WHERE p.oid=pg_catalog.to_regprocedure($1)",
                &[&name, &marker],
            )
            .map_err(db_error)?;
        match function {
            Some(function) => {
                if function.get::<_, String>(0) != return_type
                    || function.get::<_, String>(1) != "plpgsql"
                    || function.get::<_, String>(2) != volatility
                    || function.get::<_, bool>(3)
                    || !function.get::<_, bool>(4)
                    || !function.get::<_, bool>(5)
                {
                    return Err(incompatible_schema());
                }
            }
            None => needs_initialization = true,
        }
    }

    Ok(if needs_initialization {
        SchemaState::NeedsInitialization
    } else {
        SchemaState::Ready
    })
}

fn initialize_schema(tx: &mut Transaction<'_>) -> PathLockResult<()> {
    // Fix catalog deparsing and function resolution independently of the DSN's
    // search_path. All persistent objects still live in the public schema.
    tx.batch_execute("SET LOCAL search_path = pg_catalog, public")
        .map_err(db_error)?;
    if inspect_schema(tx)? == SchemaState::Ready {
        return Ok(());
    }
    tx.batch_execute(INITIALIZE_SCHEMA).map_err(|error| {
        if error.code().is_some_and(|code| code.code() == "42501") {
            PathLockError::Io(
                "PostgreSQL PathLock schema requires initialization or migration; \
                 ask the migration role to complete it before restarting (SQLSTATE 42501)"
                    .into(),
            )
        } else {
            db_error(error)
        }
    })?;
    if inspect_schema(tx)? != SchemaState::Ready {
        return Err(incompatible_schema());
    }
    Ok(())
}

/// Move pre-scope rows (namespace == service name) to their scoped namespaces.
fn backfill_scoped_namespace(tx: &mut Transaction<'_>, namespace: &str) -> PathLockResult<()> {
    loop {
        let updated = tx
            .execute(
                "WITH batch AS (
                     SELECT id FROM public.ov_pathlock_tokens
                      WHERE md5(namespace)=md5($1) AND namespace=$1
                      LIMIT 1000
                 )
                 UPDATE public.ov_pathlock_tokens AS t
                    SET namespace = $1 || pg_catalog.chr(31) || CASE
                        WHEN t.path IN ('/', '/local') THEN 'global'
                        WHEN t.path LIKE '/local/%'
                             AND pg_catalog.split_part(t.path, '/', 3) = '_system'
                            THEN 'scope:_system'
                        WHEN t.path LIKE '/local/%'
                             AND pg_catalog.split_part(t.path, '/', 3) <> ''
                            THEN 'scope:account:' || pg_catalog.split_part(t.path, '/', 3)
                        ELSE 'default'
                    END
                   FROM batch
                  WHERE t.id = batch.id",
                &[&namespace],
            )
            .map_err(db_error)?;
        if updated == 0 {
            break;
        }
    }
    Ok(())
}

fn db_error(error: postgres::Error) -> PathLockError {
    // Do not expose server messages: they can contain SQL parameters or credentials.
    if error
        .code()
        .is_some_and(|code| matches!(code.code(), "55P03" | "57014" | "40P01" | "40001"))
    {
        PathLockError::Busy {
            lock_path: "postgres".into(),
            operation: "transaction".into(),
        }
    } else {
        PathLockError::Io(format!(
            "PostgreSQL PathLock operation failed (SQLSTATE {})",
            error.code().map_or("connection", |code| code.code())
        ))
    }
}

fn connect(config: &Config) -> PathLockResult<Client> {
    let tls = native_tls::TlsConnector::builder()
        .build()
        .map_err(|_| PathLockError::Io("PostgreSQL TLS initialization failed".into()))?;
    let mut client = config
        .connect(MakeTlsConnector::new(tls))
        .map_err(db_error)?;
    client.batch_execute(SESSION_SETTINGS).map_err(db_error)?;
    Ok(client)
}

fn timestamp(time: u128) -> String {
    format!("{time:039}")
}

fn token(row: &postgres::Row) -> PathLockResult<LockToken> {
    LockTokenCodec::decode(row.get::<_, &str>("token"))
        .map_err(|_| PathLockError::Internal("invalid PostgreSQL PathLock token".into()))
}

fn validate_owner(owner: &str) -> PathLockResult<()> {
    if owner.is_empty() || owner.contains(':') {
        return Err(PathLockError::InvalidRequest("invalid lock owner".into()));
    }
    Ok(())
}

/// Preserve the manager's lease duration, while using only the primary's clock.
fn clock(tx: &mut Transaction<'_>, now: u128, stale: u128) -> PathLockResult<(u128, u128)> {
    let raw: String = tx
        .query_one(
            "SELECT floor(extract(epoch FROM clock_timestamp()) * 1000000000)::text",
            &[],
        )
        .map_err(db_error)?
        .get(0);
    let db_now = raw
        .parse::<u128>()
        .map_err(|_| PathLockError::Internal("invalid PostgreSQL clock".into()))?;
    Ok((db_now, db_now.saturating_sub(now.saturating_sub(stale))))
}

/// Rebase new/renewed references, preserving unchanged database-clock history.
fn normalize_token_time(value: &mut LockToken, previous: Option<&LockToken>, db_now: u128) {
    let previous = previous.filter(|old| old.owner_id == value.owner_id);
    if value.holders.is_empty() {
        if !previous.is_some_and(|old| old.holders.is_empty() && old.time_ns == value.time_ns) {
            value.time_ns = db_now;
        }
        return;
    }
    for holder in &mut value.holders {
        let unchanged = previous.is_some_and(|old| {
            old.holders
                .iter()
                .any(|h| h.id == holder.id && h.time_ns == holder.time_ns)
                // add_holder preserves a live legacy reference during conversion.
                || (old.holders.is_empty()
                    && holder.id == "legacy"
                    && holder.time_ns == old.time_ns)
        });
        if !unchanged {
            holder.time_ns = db_now;
        }
    }
    value.recompute();
}

struct TxStore<'a, 'b> {
    tx: &'a mut Transaction<'b>,
    namespace: &'a str,
    // The namespace gate protects both existing and absent paths. Keep this
    // cache inside the transaction, and synchronize it after successful writes.
    reads: HashMap<String, Option<LockToken>>,
    #[cfg(test)]
    read_queries: usize,
}

impl TxStore<'_, '_> {
    fn delete(&mut self, path: &str) -> PathLockResult<bool> {
        let count = self
            .tx
            .execute(
                "DELETE FROM public.ov_pathlock_tokens
                 WHERE md5(namespace)=md5($1) AND namespace=$1
                 AND md5(path)=md5($2) AND path=$2",
                &[&self.namespace, &path],
            )
            .map_err(db_error)?;
        self.reads.insert(path.into(), None);
        Ok(count == 1)
    }
}

impl HolderStore for TxStore<'_, '_> {
    fn get(&mut self, path: &str) -> PathLockResult<Option<LockToken>> {
        if let Some(value) = self.reads.get(path) {
            return Ok(value.clone());
        }
        let value = self
            .tx
            .query_opt(
                "SELECT token FROM public.ov_pathlock_tokens
                 WHERE md5(namespace)=md5($1) AND namespace=$1
                 AND md5(path)=md5($2) AND path=$2",
                &[&self.namespace, &path],
            )
            .map_err(db_error)?
            .as_ref()
            .map(token)
            .transpose()?;
        #[cfg(test)]
        {
            self.read_queries += 1;
        }
        self.reads.insert(path.into(), value.clone());
        Ok(value)
    }

    fn put(&mut self, path: &str, value: &LockToken) -> PathLockResult<()> {
        // Every caller holds the namespace gate. A non-unique hash index allows
        // colliding paths to coexist; never use a hash as an ON CONFLICT identity.
        let updated = self
            .tx
            .execute(
                "UPDATE public.ov_pathlock_tokens SET owner=$3,time_ns=$4,token=$5
                 WHERE md5(namespace)=md5($1) AND namespace=$1
                 AND md5(path)=md5($2) AND path=$2",
                &[
                    &self.namespace,
                    &path,
                    &value.owner_id,
                    &timestamp(value.time_ns),
                    &LockTokenCodec::encode(value),
                ],
            )
            .map_err(db_error)?;
        if updated == 0 {
            self.tx
                .execute(
                    "INSERT INTO public.ov_pathlock_tokens(namespace,path,owner,time_ns,token)
                 VALUES ($1,$2,$3,$4,$5)",
                    &[
                        &self.namespace,
                        &path,
                        &value.owner_id,
                        &timestamp(value.time_ns),
                        &LockTokenCodec::encode(value),
                    ],
                )
                .map_err(db_error)?;
        }
        self.reads.insert(path.into(), Some(value.clone()));
        Ok(())
    }

    fn remove_stale(
        &mut self,
        path: &str,
        subtree: bool,
        owner: &str,
        stale: u128,
    ) -> PathLockResult<usize> {
        if !subtree {
            let count = self
                .tx
                .execute(
                    "DELETE FROM public.ov_pathlock_tokens
                     WHERE md5(namespace)=md5($1) AND namespace=$1
                     AND md5(path)=md5($2) AND path=$2 AND owner<>$3 AND time_ns<$4",
                    &[&self.namespace, &path, &owner, &timestamp(stale)],
                )
                .map_err(db_error)?;
            if count > 0 {
                self.reads.insert(path.into(), None);
            }
            return Ok(count as usize);
        }
        let (lower, upper) = descendant_bounds(path);
        let count = self
            .tx
            .execute(
                "DELETE FROM public.ov_pathlock_tokens
             WHERE md5(namespace)=md5($1) AND namespace=$1 AND owner<>$2
             AND time_ns<$3 AND (
                 (md5(path)=md5($4) AND path=$4) OR
                 ($5 AND public.path_prefix_2048(path)>=public.path_prefix_2048($6)
                     AND public.path_prefix_2048(path)<=public.path_prefix_2048($7)
                     AND path>=$6 AND path<$7 AND path<>$4))",
                &[
                    &self.namespace,
                    &owner,
                    &timestamp(stale),
                    &path,
                    &subtree,
                    &lower,
                    &upper,
                ],
            )
            .map_err(db_error)?;
        if count > 0 {
            // Some rows survive the owner/expiry predicate. Re-read affected
            // entries rather than treating the entire subtree as absent.
            self.reads.retain(|cached, _| {
                cached != path
                    && !(cached.as_str() >= lower.as_str() && cached.as_str() < upper.as_str())
            });
        }
        // A no-op cleanup must retain shared-ancestor and negative reads.
        Ok(count as usize)
    }

    fn live_descendant(
        &mut self,
        root: &str,
        owner: &str,
        stale: u128,
    ) -> PathLockResult<Option<(String, LockToken)>> {
        let (lower, upper) = descendant_bounds(root);
        // Prefix truncation can make both bounds equal. The coarse upper
        // comparison must be inclusive; full C-collated paths resolve ties.
        self.tx
            .query_opt(
                "SELECT path,token FROM public.ov_pathlock_tokens
             WHERE md5(namespace)=md5($1) AND namespace=$1
             AND public.path_prefix_2048(path)>=public.path_prefix_2048($2)
             AND public.path_prefix_2048(path)<=public.path_prefix_2048($3)
             AND path>=$2 AND path<$3 AND path<>$4
             AND owner<>$5 AND time_ns>=$6 LIMIT 1",
                &[
                    &self.namespace,
                    &lower,
                    &upper,
                    &root,
                    &owner,
                    &timestamp(stale),
                ],
            )
            .map_err(db_error)?
            .map(|row| Ok((row.get("path"), token(&row)?)))
            .transpose()
    }
}

#[derive(serde::Deserialize)]
struct AcquireResponse {
    status: String,
    #[serde(default)]
    stale_removed: usize,
    #[serde(default)]
    acquisitions: Vec<AcquireAcquisition>,
    lock_path: Option<String>,
    owner: Option<String>,
    kind: Option<String>,
    message: Option<String>,
}

#[derive(serde::Deserialize)]
struct AcquireAcquisition {
    path: String,
    previous: Option<String>,
    replacement: String,
}

fn parse_acquire_response(text: &str) -> PathLockResult<AtomicAcquisitionResult> {
    let invalid = || PathLockError::Internal("invalid PostgreSQL PathLock acquire result".into());
    let decode = |text: &str| {
        LockTokenCodec::decode(text)
            .map_err(|_| PathLockError::Internal("invalid PostgreSQL PathLock token".into()))
    };
    let response: AcquireResponse = serde_json::from_str(text).map_err(|_| invalid())?;
    match response.status.as_str() {
        "ok" => {
            let acquisitions = response
                .acquisitions
                .into_iter()
                .map(|item| {
                    let replacement = decode(&item.replacement)?;
                    let change = match item.previous.as_deref() {
                        Some(previous) => AcquisitionChange::Upgraded {
                            previous: decode(previous)?,
                            replacement,
                        },
                        None => AcquisitionChange::Created { replacement },
                    };
                    Ok(AtomicAcquisition {
                        handle: item.path,
                        change,
                    })
                })
                .collect::<PathLockResult<Vec<_>>>()?;
            Ok(AtomicAcquisitionResult {
                acquisitions,
                stale_tokens_removed: response.stale_removed,
            })
        }
        "conflict" => Err(PathLockError::Conflict {
            lock_path: response.lock_path.ok_or_else(invalid)?,
            owner: response.owner.ok_or_else(invalid)?,
            kind: response
                .kind
                .as_deref()
                .and_then(|kind| kind.chars().next())
                .and_then(PathLockKind::from_code)
                .ok_or_else(invalid)?,
        }),
        "handoff_recovery" => Err(PathLockError::HandoffRecoveryRequired {
            reason: HandoffRecoveryReason::TokenUnavailable,
        }),
        "invalid_request" => Err(PathLockError::InvalidRequest(
            response
                .message
                .unwrap_or_else(|| "invalid PostgreSQL PathLock request".into()),
        )),
        _ => Err(invalid()),
    }
}

fn map_refresh_error(error: &PathLockError) -> PathLockError {
    match error {
        PathLockError::Busy {
            lock_path,
            operation,
        } => PathLockError::Busy {
            lock_path: lock_path.clone(),
            operation: operation.clone(),
        },
        _ => PathLockError::Io(error.to_string()),
    }
}

impl PostgresPathLockProvider {
    /// Resolve credentials once from an environment variable.
    /// Use sslmode=require for remote databases; native TLS verifies the hostname
    /// and certificate against the system trust store.
    pub fn from_env(variable: &str, namespace: &str, expire_secs: f64) -> PathLockResult<Self> {
        if variable.trim().is_empty() || namespace.trim().is_empty() {
            return Err(PathLockError::InvalidRequest(
                "PostgreSQL PathLock requires postgres_dsn_env and service_name".into(),
            ));
        }
        if namespace.contains('\x1f') {
            return Err(PathLockError::InvalidRequest(
                "PostgreSQL PathLock service_name must not contain the reserved scope separator"
                    .into(),
            ));
        }
        let lock_expire_ns = Duration::try_from_secs_f64(expire_secs)
            .ok()
            .filter(|duration| *duration >= Duration::from_secs(1))
            .ok_or_else(|| {
                PathLockError::InvalidRequest(
                    "PostgreSQL PathLock expiry must be finite, >= 1 second, and representable"
                        .into(),
                )
            })?
            .as_nanos();
        let dsn = std::env::var(variable).map_err(|_| {
            PathLockError::InvalidRequest(
                "PostgreSQL connection environment variable is unset".into(),
            )
        })?;
        let mut config: Config = dsn.parse().map_err(|_| {
            PathLockError::InvalidRequest("invalid PostgreSQL connection configuration".into())
        })?;
        config.connect_timeout(CONNECT_TIMEOUT);
        config.application_name(&format!("ov-pathlock:{namespace}"));
        let mut client = connect(&config)?;
        // Read catalogs after the initialization gate using a fresh snapshot,
        // even if the connection defaults to Repeatable Read.
        let mut tx = client
            .build_transaction()
            .isolation_level(IsolationLevel::ReadCommitted)
            .start()
            .map_err(db_error)?;
        // A separate, global initialization lock serializes concurrent CREATE TABLE.
        tx.query_one("SELECT pg_advisory_xact_lock(187003451, 0)", &[])
            .map_err(db_error)?;
        initialize_schema(&mut tx)?;
        backfill_scoped_namespace(&mut tx, namespace)?;
        tx.commit().map_err(db_error)?;
        Ok(Self {
            pool: Arc::new(PostgresPool::new(config, client)),
            namespace: namespace.to_owned(),
            lock_expire_ns,
        })
    }

    fn scoped_namespace(&self, scope: &LockScope) -> String {
        format!("{}\x1f{}", self.namespace, scope.key_suffix())
    }

    fn resolve_scope(&self, path: &str) -> PathLockResult<LockScope> {
        validate_path(path)?;
        Ok(scope_for_path(path))
    }

    fn resolve_path_namespace(&self, path: &str) -> PathLockResult<String> {
        let scope = self.resolve_scope(path)?;
        Ok(self.scoped_namespace(&scope))
    }

    async fn with_pool_client<T, F>(&self, operation: F) -> PathLockResult<T>
    where
        T: Send + 'static,
        F: FnOnce(&mut Client) -> (PathLockResult<T>, bool) + Send + 'static,
    {
        let pool = self.pool.clone();
        let permit =
            pool.permits.clone().acquire_owned().await.map_err(|_| {
                PathLockError::Internal("PostgreSQL connection pool is closed".into())
            })?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let mut client = {
                let mut idle = pool.idle.lock().map_err(|_| {
                    PathLockError::Internal("PostgreSQL connection pool mutex poisoned".into())
                })?;
                idle.pop()
            };
            if client.as_ref().is_none_or(Client::is_closed) {
                client = Some(connect(&pool.config)?);
            }
            let mut client = client.expect("pooled connection available");
            let (result, reuse) = operation(&mut client);
            let healthy = reuse && !client.is_closed();
            if healthy {
                if let Ok(mut idle) = pool.idle.lock() {
                    idle.push(client);
                }
            }
            result
        })
        .await
        .map_err(|_| PathLockError::Internal("PostgreSQL worker failed".into()))?
    }

    async fn run_autocommit<T, F>(&self, operation: F) -> PathLockResult<T>
    where
        T: Send + 'static,
        F: FnOnce(&mut Client) -> PathLockResult<T> + Send + 'static,
    {
        self.with_pool_client(move |client| {
            let result = operation(client);
            let reuse = autocommit_reuse(&result);
            (result, reuse)
        })
        .await
    }

    async fn run_scoped<T, F>(
        &self,
        scoped_namespace: String,
        locks: Vec<String>,
        operation: F,
    ) -> PathLockResult<T>
    where
        T: Send + 'static,
        F: FnOnce(&mut TxStore<'_, '_>) -> PathLockResult<T> + Send + 'static,
    {
        self.with_pool_client(move |client| {
            let mut reuse_connection = false;
            let result = (|| {
                // Obtain a fresh snapshot after waiting for the advisory locks,
                // even when the connection's default isolation is Repeatable Read.
                let mut tx = client
                    .build_transaction()
                    .isolation_level(IsolationLevel::ReadCommitted)
                    .start()
                    .map_err(db_error)?;
                if !locks.is_empty() {
                    tx.query_one(
                        "SELECT public.ov_pathlock_lock_paths($1, $2)",
                        &[&scoped_namespace, &locks],
                    )
                    .map_err(db_error)?;
                }
                let result = operation(&mut TxStore {
                    tx: &mut tx,
                    namespace: &scoped_namespace,
                    reads: HashMap::new(),
                    #[cfg(test)]
                    read_queries: 0,
                });
                match result {
                    Ok(value) => {
                        tx.commit().map_err(db_error)?;
                        reuse_connection = true;
                        Ok(value)
                    }
                    Err(error) => {
                        // Retain a business-conflict connection only after the
                        // server confirms rollback. Drop alone cannot tell us
                        // whether rollback failed on an otherwise open socket.
                        tx.rollback().map_err(db_error)?;
                        reuse_connection = matches!(error, PathLockError::Conflict { .. });
                        Err(error)
                    }
                }
            })();
            (result, reuse_connection)
        })
        .await
    }

    #[cfg(test)]
    async fn run<T, F>(&self, operation: F) -> PathLockResult<T>
    where
        T: Send + 'static,
        F: FnOnce(&mut TxStore<'_, '_>) -> PathLockResult<T> + Send + 'static,
    {
        let namespace = self.scoped_namespace(&LockScope::Default);
        self.run_scoped(namespace, Vec::new(), operation).await
    }

    #[cfg(test)]
    fn idle_connections(&self) -> usize {
        self.pool.idle.lock().map(|idle| idle.len()).unwrap_or(0)
    }

    async fn mutate_paths(
        &self,
        scoped_namespace: String,
        paths: Vec<String>,
        owner: String,
        holder: String,
        now: String,
        stale: String,
        release: bool,
    ) -> PathLockResult<Vec<bool>> {
        let mode = if release {
            PostgresLockMode::Release
        } else {
            PostgresLockMode::Tree
        };
        let locks = build_lock_entries(paths.iter().map(|path| (path.as_str(), mode)));
        self.run_autocommit(move |client| {
            let row = client
                .query_one(
                    "SELECT public.ov_pathlock_mutate($1, $2, $3, $4, $5, $6, $7, $8)::text",
                    &[
                        &scoped_namespace,
                        &paths,
                        &locks,
                        &owner,
                        &holder,
                        &now,
                        &stale,
                        &release,
                    ],
                )
                .map_err(db_error)?;
            let text: String = row.get(0);
            serde_json::from_str(&text).map_err(|_| {
                PathLockError::Internal("invalid PostgreSQL PathLock mutate result".into())
            })
        })
        .await
    }
}

fn autocommit_reuse<T>(result: &PathLockResult<T>) -> bool {
    matches!(
        result,
        Ok(_)
            | Err(PathLockError::Busy { .. })
            | Err(PathLockError::Conflict { .. })
            | Err(PathLockError::HandoffRecoveryRequired { .. })
            | Err(PathLockError::InvalidRequest(_))
    )
}

#[async_trait]
impl PathLockProvider for PostgresPathLockProvider {
    async fn replace_holder(
        &self,
        path: &str,
        owner: &str,
        holder: &str,
        restored: LockHolder,
        _stale_before: u128,
    ) -> PathLockResult<()> {
        let scoped_namespace = self.resolve_path_namespace(path)?;
        let locks = build_lock_entries([(path, PostgresLockMode::Tree)]);
        let lock_expire_ns = self.lock_expire_ns;
        let (path, owner, holder) = (path.to_owned(), owner.to_owned(), holder.to_owned());
        self.run_scoped(scoped_namespace, locks, move |store| {
            // Use the configured duration and database clock for rollback.
            let (_, stale) = clock(store.tx, lock_expire_ns, 0)?;
            let Some(mut value) = store.get(&path)? else {
                return Ok(());
            };
            if value.owner_id != owner || !value.holders.iter().any(|h| h.id == holder) {
                return Ok(());
            }
            value
                .holders
                .retain(|h| h.id != holder && h.time_ns >= stale);
            if restored.time_ns >= stale && !value.holders.iter().any(|h| h.id == restored.id) {
                value.holders.push(restored);
            }
            value.recompute();
            if value.holders.is_empty() {
                store.delete(&path)?;
            } else {
                store.put(&path, &value)?;
            }
            Ok(())
        })
        .await
    }

    fn name(&self) -> &'static str {
        "postgres"
    }
    fn handle_mode(&self) -> PathLockHandleMode {
        PathLockHandleMode::LogicalPath
    }

    async fn try_acquire_holders_atomic(
        &self,
        requests: &[PathLockRequest],
        owner: &str,
        holder: &str,
        now: u128,
        stale: u128,
        source: Option<&str>,
    ) -> PathLockResult<AtomicAcquisitionResult> {
        if requests.is_empty()
            || !LockTokenCodec::valid_id(owner)
            || !LockTokenCodec::valid_id(holder)
        {
            return Err(PathLockError::InvalidRequest(
                "invalid holder acquisition".into(),
            ));
        }
        let mut scope: Option<LockScope> = None;
        let mut request_values = Vec::with_capacity(requests.len());
        let mut lock_entries = Vec::with_capacity(requests.len());
        for request in requests {
            validate_path(&request.path)?;
            validate_tree_scope("postgres", &request.path, request.kind)?;
            lock_entries.push((
                request.path.clone(),
                PostgresLockMode::from_kind(request.kind),
            ));
            let current = scope_for_path(&request.path);
            if let Some(existing) = &scope {
                if existing.key_suffix() != current.key_suffix() {
                    return Err(PathLockError::InvalidRequest(
                        "postgres PathLock batch paths must belong to one scope".into(),
                    ));
                }
            } else {
                scope = Some(current);
            }
            request_values.push(json!({
                "path": request.path,
                "kind": request.kind.to_code().to_string(),
                "ancestors": ancestors_within_scope(&request.path),
            }));
        }
        let scope = scope.expect("nonempty requests");
        let scoped_namespace = self.scoped_namespace(&scope);
        let locks = build_lock_entries(
            lock_entries
                .iter()
                .map(|(path, mode)| (path.as_str(), *mode)),
        );
        let requests_json = serde_json::to_string(&request_values).map_err(|_| {
            PathLockError::Internal("failed to encode PostgreSQL PathLock requests".into())
        })?;
        let (owner, holder, source) = (
            owner.to_owned(),
            holder.to_owned(),
            source.map(str::to_owned),
        );
        let now = timestamp(now);
        let stale = timestamp(stale);
        self.run_autocommit(move |client| {
            let row = client
                .query_one(
                    "SELECT public.ov_pathlock_acquire($1, $2::text::jsonb, $3, $4, $5, $6, $7, $8)::text",
                    &[
                        &scoped_namespace,
                        &requests_json,
                        &locks,
                        &owner,
                        &holder,
                        &now,
                        &stale,
                        &source,
                    ],
                )
                .map_err(db_error)?;
            let text: String = row.get(0);
            parse_acquire_response(&text)
        })
        .await
    }

    async fn mutate_holder(
        &self,
        path: &str,
        owner: &str,
        holder: &str,
        now: u128,
        stale: u128,
        release: bool,
    ) -> PathLockResult<bool> {
        let scoped_namespace = self.resolve_path_namespace(path)?;
        let changed = self
            .mutate_paths(
                scoped_namespace,
                vec![path.to_owned()],
                owner.to_owned(),
                holder.to_owned(),
                timestamp(now),
                timestamp(stale),
                release,
            )
            .await?;
        Ok(changed.first().copied().unwrap_or(false))
    }

    async fn refresh_holders(
        &self,
        paths: &[String],
        owner: &str,
        holder: &str,
        now: u128,
        stale: u128,
    ) -> Vec<PathLockResult<bool>> {
        if paths.is_empty() {
            return Vec::new();
        }
        let mut groups: std::collections::BTreeMap<String, Vec<(usize, String)>> =
            std::collections::BTreeMap::new();
        for (index, path) in paths.iter().enumerate() {
            match self.resolve_path_namespace(path) {
                Ok(namespace) => groups
                    .entry(namespace)
                    .or_default()
                    .push((index, path.clone())),
                Err(error) => {
                    return paths
                        .iter()
                        .map(|_| Err(map_refresh_error(&error)))
                        .collect();
                }
            }
        }
        let mut results: Vec<Option<PathLockResult<bool>>> =
            (0..paths.len()).map(|_| None).collect();
        let now = timestamp(now);
        let stale = timestamp(stale);
        for (namespace, entries) in groups {
            let group_paths: Vec<String> = entries.iter().map(|(_, path)| path.clone()).collect();
            let indices: Vec<usize> = entries.iter().map(|(index, _)| *index).collect();
            match self
                .mutate_paths(
                    namespace,
                    group_paths,
                    owner.to_owned(),
                    holder.to_owned(),
                    now.clone(),
                    stale.clone(),
                    false,
                )
                .await
            {
                Ok(changed) => {
                    for (index, value) in indices.into_iter().zip(changed.into_iter()) {
                        results[index] = Some(Ok(value));
                    }
                }
                Err(error) => {
                    for index in indices {
                        results[index] = Some(Err(map_refresh_error(&error)));
                    }
                }
            }
        }
        results
            .into_iter()
            .map(|result| {
                result.unwrap_or_else(|| {
                    Err(PathLockError::Internal(
                        "missing PostgreSQL PathLock refresh result".into(),
                    ))
                })
            })
            .collect()
    }

    async fn read_token(&self, path: &str) -> PathLockResult<Option<LockToken>> {
        let scoped_namespace = self.resolve_path_namespace(path)?;
        let path = path.to_owned();
        self.run_autocommit(move |client| {
            let row = client
                .query_opt(
                    "SELECT token FROM public.ov_pathlock_tokens
                     WHERE md5(namespace)=md5($1) AND namespace=$1
                     AND md5(path)=md5($2) AND path=$2",
                    &[&scoped_namespace, &path],
                )
                .map_err(db_error)?;
            row.as_ref().map(token).transpose()
        })
        .await
    }

    async fn try_create_token(&self, path: &str, value: &LockToken) -> PathLockResult<()> {
        validate_path(path)?;
        validate_owner(&value.owner_id)?;
        validate_tree_scope("postgres", path, value.lock_type)?;
        let scoped_namespace = self.resolve_path_namespace(path)?;
        let locks = build_lock_entries([(path, PostgresLockMode::from_kind(value.lock_type))]);
        let (path, mut value) = (path.to_owned(), value.clone());
        self.run_scoped(scoped_namespace, locks, move |store| {
            if let Some(existing) = store.get(&path)? {
                return Err(PathLockError::Conflict {
                    lock_path: path.clone(),
                    owner: existing.owner_id,
                    kind: existing.lock_type,
                });
            }
            let (db_now, _) = clock(store.tx, value.time_ns, 0)?;
            normalize_token_time(&mut value, None, db_now);
            store.put(&path, &value)
        })
        .await
    }

    async fn compare_and_write_token(
        &self,
        path: &str,
        expected: &LockToken,
        replacement: &LockToken,
    ) -> PathLockResult<bool> {
        validate_path(path)?;
        validate_owner(&replacement.owner_id)?;
        validate_tree_scope("postgres", path, replacement.lock_type)?;
        let scoped_namespace = self.resolve_path_namespace(path)?;
        let mode = if expected.lock_type == PathLockKind::Tree
            || replacement.lock_type == PathLockKind::Tree
        {
            PostgresLockMode::Tree
        } else {
            PostgresLockMode::Exact
        };
        let locks = build_lock_entries([(path, mode)]);
        let (path, expected, mut replacement) =
            (path.to_owned(), expected.clone(), replacement.clone());
        self.run_scoped(scoped_namespace, locks, move |store| {
            let matched = store.get(&path)?.as_ref() == Some(&expected);
            if matched {
                // Compare the caller's original snapshot before rebasing writes.
                let (db_now, _) = clock(store.tx, replacement.time_ns, 0)?;
                normalize_token_time(&mut replacement, Some(&expected), db_now);
                store.put(&path, &replacement)?;
            }
            Ok(matched)
        })
        .await
    }

    async fn compare_and_remove_token(
        &self,
        path: &str,
        expected: &LockToken,
    ) -> PathLockResult<bool> {
        validate_path(path)?;
        let scoped_namespace = self.resolve_path_namespace(path)?;
        let locks = build_lock_entries([(path, PostgresLockMode::Release)]);
        let (path, expected) = (path.to_owned(), expected.clone());
        self.run_scoped(scoped_namespace, locks, move |store| {
            let matched = store.get(&path)?.as_ref() == Some(&expected);
            if matched {
                store.delete(&path)?;
            }
            Ok(matched)
        })
        .await
    }

    async fn refresh_token(&self, path: &str, owner: &str, time: u128) -> PathLockResult<bool> {
        validate_path(path)?;
        let scoped_namespace = self.resolve_path_namespace(path)?;
        let locks = build_lock_entries([(path, PostgresLockMode::Tree)]);
        let (path, owner) = (path.to_owned(), owner.to_owned());
        self.run_scoped(scoped_namespace, locks, move |store| {
            let Some(mut value) = store.get(&path)? else {
                return Ok(false);
            };
            if value.owner_id != owner || !value.holders.is_empty() {
                return Ok(false);
            }
            let (db_now, _) = clock(store.tx, time, 0)?;
            value.time_ns = db_now;
            store.put(&path, &value)?;
            Ok(true)
        })
        .await
    }

    async fn remove_token(&self, path: &str, owner: &str, _force: bool) -> PathLockResult<bool> {
        validate_path(path)?;
        let scoped_namespace = self.resolve_path_namespace(path)?;
        let locks = build_lock_entries([(path, PostgresLockMode::Release)]);
        let (path, owner) = (path.to_owned(), owner.to_owned());
        self.run_scoped(scoped_namespace, locks, move |store| {
            match store.get(&path)? {
                Some(value) if value.owner_id == owner && value.holders.is_empty() => {
                    store.delete(&path)
                }
                _ => Ok(false),
            }
        })
        .await
    }

    async fn scan_descendant_locks(&self, root: &str) -> PathLockResult<Vec<String>> {
        let scoped_namespace = self.resolve_path_namespace(root)?;
        let (lower, upper) = descendant_bounds(root);
        let root = root.to_owned();
        self.run_autocommit(move |client| {
            let rows = client
                .query(
                    "SELECT path FROM public.ov_pathlock_tokens
                     WHERE md5(namespace)=md5($1) AND namespace=$1
                     AND public.path_prefix_2048(path)>=public.path_prefix_2048($2)
                     AND public.path_prefix_2048(path)<=public.path_prefix_2048($3)
                     AND path>=$2 AND path<$3 AND path<>$4",
                    &[&scoped_namespace, &lower, &upper, &root],
                )
                .map_err(db_error)?;
            Ok(rows.into_iter().map(|row| row.get(0)).collect())
        })
        .await
    }

    async fn is_path_locked_atomic(
        &self,
        path: &str,
        now: u128,
        stale: u128,
        ignore_stale: bool,
    ) -> PathLockResult<Option<bool>> {
        let scope = self.resolve_scope(path)?;
        let scoped_namespace = self.scoped_namespace(&scope);
        let mut candidates = vec![path.to_owned()];
        candidates.extend(ancestors_within_scope(path));
        let path = path.to_owned();
        self.run_autocommit(move |client| {
            let rows = client
                .query(
                    "SELECT (SELECT pg_catalog.floor(
                                EXTRACT(EPOCH FROM pg_catalog.clock_timestamp()) * 1000000000
                            )::text) AS db_now,
                            w.path, t.token
                     FROM pg_catalog.unnest($2::text[]) AS w(path)
                     LEFT JOIN public.ov_pathlock_tokens AS t
                       ON pg_catalog.md5(t.namespace)=pg_catalog.md5($1) AND t.namespace=$1
                      AND pg_catalog.md5(t.path)=pg_catalog.md5(w.path) AND t.path=w.path",
                    &[&scoped_namespace, &candidates],
                )
                .map_err(db_error)?;
            let mut db_now: Option<u128> = None;
            let mut tokens = HashMap::new();
            for row in rows {
                if db_now.is_none() {
                    let raw: String = row.get("db_now");
                    db_now =
                        Some(raw.parse::<u128>().map_err(|_| {
                            PathLockError::Internal("invalid PostgreSQL clock".into())
                        })?);
                }
                if let Some(token_text) = row.get::<_, Option<String>>("token") {
                    let token_path: String = row.get("path");
                    let value = LockTokenCodec::decode(&token_text).map_err(|_| {
                        PathLockError::Internal("invalid PostgreSQL PathLock token".into())
                    })?;
                    tokens.insert(token_path, value);
                }
            }
            let db_now =
                db_now.ok_or_else(|| PathLockError::Internal("missing PostgreSQL clock".into()))?;
            let rebased_stale = db_now.saturating_sub(now.saturating_sub(stale));
            for ancestor in &candidates {
                if let Some(value) = tokens.get(ancestor) {
                    let kind = if ignore_stale {
                        value.live_kind(rebased_stale)
                    } else {
                        Some(value.lock_type)
                    };
                    if kind.is_some() && (ancestor == &path || kind == Some(PathLockKind::Tree)) {
                        return Ok(Some(true));
                    }
                }
            }
            Ok(Some(false))
        })
        .await
    }
}

#[cfg(test)]
mod lock_entry_tests {
    use super::*;

    #[test]
    fn builds_ordered_hierarchical_lock_entries() {
        let exact = build_lock_entries([(
            "/local/acct-a/user/u1/memories/a.md",
            PostgresLockMode::Exact,
        )]);
        assert_eq!(
            exact,
            vec![
                "S/local/acct-a",
                "S/local/acct-a/user",
                "S/local/acct-a/user/u1",
                "S/local/acct-a/user/u1/memories",
                "P/local/acct-a/user/u1/memories/a.md",
            ]
        );
        let tree = build_lock_entries([("/local/acct-a/user/u1", PostgresLockMode::Tree)]);
        assert_eq!(
            tree,
            vec![
                "S/local/acct-a",
                "S/local/acct-a/user",
                "X/local/acct-a/user/u1",
                "P/local/acct-a/user/u1",
            ]
        );
        assert_eq!(
            build_lock_entries([("/a", PostgresLockMode::Release)]),
            vec!["P/a"]
        );
        let batch = build_lock_entries([
            ("/local/acct-a/user/u1", PostgresLockMode::Tree),
            ("/local/acct-a/user/u1/memories", PostgresLockMode::Exact),
        ]);
        assert_eq!(
            batch,
            vec![
                "S/local/acct-a",
                "S/local/acct-a/user",
                "X/local/acct-a/user/u1",
                "P/local/acct-a/user/u1",
                "P/local/acct-a/user/u1/memories",
            ]
        );
    }
}

#[cfg(test)]
mod cache_tests {
    use super::*;

    async fn provider(namespace: &str) -> PostgresPathLockProvider {
        let namespace = namespace.to_owned();
        tokio::task::spawn_blocking(move || {
            PostgresPathLockProvider::from_env("OV_TEST_PG_DSN", &namespace, 30.0).unwrap()
        })
        .await
        .unwrap()
    }

    fn value(owner: &str, time: u128) -> LockToken {
        LockToken::held(owner, "h", PathLockKind::Exact, time)
    }

    #[tokio::test]
    #[ignore = "requires OV_TEST_PG_DSN"]
    async fn cached_reads_observe_insert_update_delete_and_return_independent_snapshots() {
        let p = provider(&format!("cache-test-{}", uuid::Uuid::new_v4())).await;
        p.run(|store| {
            assert!(store.get("/a")?.is_none());
            assert!(store.get("/a")?.is_none());
            assert_eq!(store.read_queries, 1, "negative reads issue one SELECT");
            let original = value("owner", 100);
            store.put("/a", &original)?;
            let mut snapshot = store.get("/a")?.unwrap();
            snapshot.owner_id = "changed-locally".into();
            assert_eq!(store.get("/a")?, Some(original));
            let replacement = value("new-owner", 200);
            store.put("/a", &replacement)?;
            assert_eq!(store.get("/a")?, Some(replacement.clone()));
            let persisted = store
                .tx
                .query_one(
                    "SELECT token FROM public.ov_pathlock_tokens WHERE namespace=$1 AND path='/a'",
                    &[&store.namespace],
                )
                .map_err(db_error)?;
            assert_eq!(token(&persisted)?, replacement);
            assert!(store.delete("/a")?);
            assert!(store.get("/a")?.is_none());
            assert!(!store.delete("/a")?);
            assert_eq!(store.read_queries, 1);
            Ok(())
        })
        .await
        .unwrap();
        assert!(p.read_token("/a").await.unwrap().is_none());
    }

    #[tokio::test]
    #[ignore = "requires OV_TEST_PG_DSN"]
    async fn stale_cleanup_invalidates_only_affected_paths_and_preserves_survivors() {
        let p = provider(&format!("cache-test-{}", uuid::Uuid::new_v4())).await;
        p.run(|store| {
            for (path, owner, time) in [
                ("/a", "other", 10),
                ("/a/stale", "other", 10),
                ("/a/live", "other", 200),
                ("/a/owned", "owner", 10),
                ("/ab", "other", 10),
                ("/outside", "other", 10),
            ] {
                store.put(path, &value(owner, time))?;
            }
            assert!(store.get("/a/missing")?.is_none());
            let reads = store.read_queries;
            assert_eq!(store.remove_stale("/a/live", false, "owner", 100)?, 0);
            assert_eq!(store.remove_stale("/a/missing", false, "owner", 100)?, 0);
            assert!(store.get("/a/live")?.is_some());
            assert!(store.get("/a/missing")?.is_none());
            assert_eq!(store.read_queries, reads, "no-op cleanup preserves reads");
            assert_eq!(store.remove_stale("/outside", false, "owner", 100)?, 1);
            assert!(store.get("/outside")?.is_none());
            assert_eq!(store.remove_stale("/a", true, "owner", 100)?, 2);
            assert!(store.get("/a")?.is_none());
            assert!(store.get("/a/stale")?.is_none());
            assert_eq!(store.get("/a/live")?, Some(value("other", 200)));
            assert_eq!(store.get("/a/owned")?, Some(value("owner", 10)));
            let reads = store.read_queries;
            assert!(store.get("/ab")?.is_some());
            assert!(store.get("/outside")?.is_none());
            assert_eq!(store.read_queries, reads, "prefix sibling stays cached");
            // Root bounds also cover every descendant, including Unicode.
            store.put("/中文/stale", &value("other", 10))?;
            assert_eq!(store.remove_stale("/", true, "owner", 100)?, 2);
            assert!(store.get("/ab")?.is_none());
            assert!(store.get("/中文/stale")?.is_none());
            assert!(store.get("/a/live")?.is_some());
            assert!(store.get("/a/owned")?.is_some());
            for path in ["/a/live", "/a/owned"] {
                store.delete(path)?;
            }
            Ok(())
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    #[ignore = "requires OV_TEST_PG_DSN"]
    async fn cache_does_not_cross_transactions_or_hide_other_provider_updates() {
        let ns = format!("cache-test-{}", uuid::Uuid::new_v4());
        let first = provider(&ns).await;
        let second = provider(&ns).await;
        assert!(first.read_token("/a").await.unwrap().is_none());
        second
            .try_create_token("/a", &value("owner", 100))
            .await
            .unwrap();
        let original = first.read_token("/a").await.unwrap().unwrap();
        let replacement = value("next-owner", 200);
        assert!(second
            .compare_and_write_token("/a", &original, &replacement)
            .await
            .unwrap());
        let current = first.read_token("/a").await.unwrap().unwrap();
        assert_eq!(current.owner_id, "next-owner");
        assert!(second
            .compare_and_remove_token("/a", &current)
            .await
            .unwrap());
        assert!(first.read_token("/a").await.unwrap().is_none());
    }

    #[tokio::test]
    #[ignore = "requires OV_TEST_PG_DSN"]
    async fn rollback_discards_cached_insert_update_and_delete() {
        let p = provider(&format!("cache-test-{}", uuid::Uuid::new_v4())).await;
        p.try_create_token("/existing", &value("owner", 100))
            .await
            .unwrap();
        p.try_create_token("/deleted", &value("owner", 100))
            .await
            .unwrap();
        let original = p.read_token("/existing").await.unwrap().unwrap();
        let deleted = p.read_token("/deleted").await.unwrap().unwrap();
        let result: PathLockResult<()> = p
            .run(|store| {
                store.put("/new", &value("owner", 100))?;
                store.put("/existing", &value("other", 200))?;
                store.delete("/deleted")?;
                assert!(store.get("/new")?.is_some());
                assert_eq!(store.get("/existing")?.unwrap().owner_id, "other");
                assert!(store.get("/deleted")?.is_none());
                Err(PathLockError::Conflict {
                    lock_path: "/blocked".into(),
                    owner: "other".into(),
                    kind: PathLockKind::Tree,
                })
            })
            .await;
        assert!(matches!(result, Err(PathLockError::Conflict { .. })));
        assert!(p.read_token("/new").await.unwrap().is_none());
        assert_eq!(
            p.read_token("/existing").await.unwrap(),
            Some(original.clone())
        );
        assert_eq!(
            p.read_token("/deleted").await.unwrap(),
            Some(deleted.clone())
        );
        p.compare_and_remove_token("/existing", &original)
            .await
            .unwrap();
        p.compare_and_remove_token("/deleted", &deleted)
            .await
            .unwrap();
    }

    #[tokio::test]
    #[ignore = "requires OV_TEST_PG_DSN"]
    async fn batch_reads_shared_ancestors_once_and_preserves_holders_on_upgrade() {
        let p = provider(&format!("cache-test-{}", uuid::Uuid::new_v4())).await;
        p.run(|store| {
            let paths = [
                "/local/account/resources/a/b/c/d/src.md",
                "/local/account/resources/a/b/c/d/dst.md",
            ];
            let requests: Vec<_> = paths
                .iter()
                .map(|path| PathLockRequest {
                    path: (*path).into(),
                    kind: PathLockKind::Exact,
                })
                .collect();
            let result = acquire_holder_records(store, &requests, "owner", "first", 100, 0, None)?;
            assert_eq!(result.acquisitions.len(), 2);
            assert_eq!(store.read_queries, 10, "one SELECT per distinct path");
            let upgrade = PathLockRequest {
                path: paths[0].into(),
                kind: PathLockKind::Tree,
            };
            acquire_holder_records(store, &[upgrade], "owner", "second", 200, 0, None)?;
            let current = store.get(paths[0])?.unwrap();
            assert_eq!(current.lock_type, PathLockKind::Tree);
            assert_eq!(current.holders.len(), 2);
            assert!(current.holders.iter().any(|h| h.id == "first"));
            assert!(current.holders.iter().any(|h| h.id == "second"));
            assert_eq!(store.read_queries, 10);
            for path in paths {
                store.delete(path)?;
            }
            Ok(())
        })
        .await
        .unwrap();
    }
}

#[cfg(test)]
mod connection_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn now() -> u128 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    }

    async fn provider(namespace: &str) -> PostgresPathLockProvider {
        let namespace = namespace.to_owned();
        tokio::task::spawn_blocking(move || {
            PostgresPathLockProvider::from_env("OV_TEST_PG_DSN", &namespace, 30.0).unwrap()
        })
        .await
        .unwrap()
    }

    async fn backend_pid(provider: &PostgresPathLockProvider) -> i32 {
        provider
            .run(|store| {
                Ok(store
                    .tx
                    .query_one("SELECT pg_backend_pid()", &[])
                    .map_err(db_error)?
                    .get::<_, i32>(0))
            })
            .await
            .unwrap()
    }

    async fn acquire(
        provider: &PostgresPathLockProvider,
        requests: &[PathLockRequest],
        owner: &str,
    ) -> PathLockResult<AtomicAcquisitionResult> {
        let now = now();
        provider
            .try_acquire_holders_atomic(
                requests,
                owner,
                "h",
                now,
                now.saturating_sub(30_000_000_000),
                None,
            )
            .await
    }

    async fn mutate(provider: &PostgresPathLockProvider, path: &str, owner: &str, release: bool) {
        let now = now();
        assert!(provider
            .mutate_holder(
                path,
                owner,
                "h",
                now,
                now.saturating_sub(30_000_000_000),
                release,
            )
            .await
            .unwrap());
    }

    #[tokio::test]
    #[ignore = "requires OV_TEST_PG_DSN"]
    async fn business_conflicts_reuse_connection_after_confirmed_rollback() {
        let namespace = format!("connection-test-{}", uuid::Uuid::new_v4());
        let owner = provider(&namespace).await;
        let contender = provider(&namespace).await;
        acquire(
            &owner,
            &[PathLockRequest {
                path: "/held".into(),
                kind: PathLockKind::Tree,
            }],
            "owner",
        )
        .await
        .unwrap();
        acquire(
            &contender,
            &[PathLockRequest {
                path: "/own".into(),
                kind: PathLockKind::Exact,
            }],
            "contender",
        )
        .await
        .unwrap();
        let original = owner.read_token("/held").await.unwrap().unwrap();
        let pid = backend_pid(&contender).await;
        for _ in 0..3 {
            assert!(matches!(
                acquire(
                    &contender,
                    &[
                        PathLockRequest {
                            path: "/new".into(),
                            kind: PathLockKind::Exact,
                        },
                        PathLockRequest {
                            path: "/held/child".into(),
                            kind: PathLockKind::Exact,
                        },
                    ],
                    "contender",
                )
                .await,
                Err(PathLockError::Conflict { .. })
            ));
            assert!(contender.read_token("/new").await.unwrap().is_none());
            assert_eq!(
                contender.read_token("/held").await.unwrap().unwrap(),
                original
            );
            mutate(&contender, "/own", "contender", false).await;
            assert_eq!(backend_pid(&contender).await, pid);
        }
        // Successful rollback also releases the namespace transaction gate.
        mutate(&owner, "/held", "owner", true).await;
        acquire(
            &contender,
            &[PathLockRequest {
                path: "/held/child".into(),
                kind: PathLockKind::Exact,
            }],
            "contender",
        )
        .await
        .unwrap();
        mutate(&contender, "/held/child", "contender", true).await;
        mutate(&contender, "/own", "contender", true).await;
        assert_eq!(backend_pid(&contender).await, pid);
    }

    #[tokio::test]
    #[ignore = "requires OV_TEST_PG_DSN"]
    async fn sql_and_rollback_errors_discard_connection() {
        let namespace = format!("connection-test-{}", uuid::Uuid::new_v4());
        let provider = provider(&namespace).await;
        let first_pid = backend_pid(&provider).await;
        let result = provider
            .run(|store| store.tx.batch_execute("SELECT 1/0").map_err(db_error))
            .await;
        assert!(matches!(result, Err(PathLockError::Io(_))));
        assert_eq!(provider.idle_connections(), 0);
        let second_pid = backend_pid(&provider).await;
        assert_ne!(second_pid, first_pid);

        let result = provider
            .run::<(), _>(|store| {
                let pid: i32 = store
                    .tx
                    .query_one("SELECT pg_backend_pid()", &[])
                    .map_err(db_error)?
                    .get(0);
                let dsn = std::env::var("OV_TEST_PG_DSN").unwrap();
                let mut admin = Client::connect(&dsn, postgres::NoTls).unwrap();
                assert!(admin
                    .query_one("SELECT pg_terminate_backend($1)", &[&pid])
                    .unwrap()
                    .get::<_, bool>(0));
                // Report a business conflict, but make the subsequent rollback
                // fail. The connection must not be retained based on the error alone.
                Err(PathLockError::Conflict {
                    lock_path: "/held".into(),
                    owner: "owner".into(),
                    kind: PathLockKind::Exact,
                })
            })
            .await;
        assert!(matches!(result, Err(PathLockError::Io(_))));
        assert_eq!(provider.idle_connections(), 0);
        assert_ne!(backend_pid(&provider).await, second_pid);
    }

    #[tokio::test]
    #[ignore = "requires OV_TEST_PG_DSN"]
    async fn commit_error_discards_connection_without_replaying_operation() {
        let namespace = format!("connection-test-{}", uuid::Uuid::new_v4());
        let provider = provider(&namespace).await;
        let pid = backend_pid(&provider).await;
        let calls = Arc::new(AtomicUsize::new(0));
        let operation_calls = calls.clone();
        let result = provider
            .run(move |store| {
                operation_calls.fetch_add(1, Ordering::SeqCst);
                // The insert succeeds; the deferred constraint fails at COMMIT.
                store
                    .tx
                    .batch_execute(
                        "CREATE TEMP TABLE ov_pathlock_commit_failure (
                             id INT PRIMARY KEY DEFERRABLE INITIALLY DEFERRED
                         );
                         INSERT INTO ov_pathlock_commit_failure VALUES (1),(1)",
                    )
                    .map_err(db_error)
            })
            .await;
        assert!(matches!(result, Err(PathLockError::Io(_))));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(provider.idle_connections(), 0);
        assert_ne!(backend_pid(&provider).await, pid);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }
}

#[cfg(test)]
mod schema_tests {
    use super::*;

    // These two tests use a separate disposable database. The admin DSN must
    // own its schema objects and be able to SET ROLE to the runtime DSN's user.
    // The runtime user needs CONNECT, public USAGE, table DML and function
    // EXECUTE, but must not own the table or have public CREATE.
    fn provisioned_schema() -> (Client, String) {
        let admin_dsn = std::env::var("OV_TEST_PG_SCHEMA_ADMIN_DSN").unwrap();
        let runtime_dsn = std::env::var("OV_TEST_PG_SCHEMA_RUNTIME_DSN").unwrap();
        let mut admin = Client::connect(&admin_dsn, postgres::NoTls).unwrap();
        let mut tx = admin.transaction().unwrap();
        tx.batch_execute(SET_TIMEOUTS).unwrap();
        tx.query_one("SELECT pg_advisory_xact_lock(187003451, 0)", &[])
            .unwrap();
        initialize_schema(&mut tx).unwrap();
        tx.commit().unwrap();
        let mut runtime = Client::connect(&runtime_dsn, postgres::NoTls).unwrap();
        let row = runtime
            .query_one(
                "SELECT current_user::text,
                        has_schema_privilege('public','CREATE'),
                        pg_has_role(c.relowner,'USAGE'),
                        has_table_privilege(c.oid,'SELECT,INSERT,UPDATE,DELETE'),
                        has_function_privilege('public.path_prefix_2048(text)','EXECUTE')
                        AND has_function_privilege(
                            'public.ov_pathlock_acquire(text,jsonb,text[],text,text,text,text,text)',
                            'EXECUTE')
                        AND has_function_privilege(
                            'public.ov_pathlock_lock_paths(text,text[])',
                            'EXECUTE')
                 FROM pg_catalog.pg_class c
                 WHERE c.oid='public.ov_pathlock_tokens'::regclass",
                &[],
            )
            .unwrap();
        assert!(!row.get::<_, bool>(1), "runtime role must lack CREATE");
        assert!(
            !row.get::<_, bool>(2),
            "runtime role must not own the table"
        );
        assert!(row.get::<_, bool>(3));
        assert!(row.get::<_, bool>(4));
        assert_eq!(
            admin
                .query_one("SELECT current_database()::text", &[])
                .unwrap()
                .get::<_, String>(0),
            runtime
                .query_one("SELECT current_database()::text", &[])
                .unwrap()
                .get::<_, String>(0)
        );
        (admin, row.get(0))
    }

    #[tokio::test]
    #[ignore = "requires separate OV_TEST_PG_SCHEMA_ADMIN_DSN and OV_TEST_PG_SCHEMA_RUNTIME_DSN"]
    async fn provisioned_schema_runtime_role_can_build_and_use_locks() {
        use crate::core::builder::{build_default_stack, RagfsConfig};
        use crate::lock::PathLockConfig;

        tokio::task::spawn_blocking(|| drop(provisioned_schema()))
            .await
            .unwrap();
        let namespace = format!("schema-runtime-{}", uuid::Uuid::new_v4());
        let config = || RagfsConfig {
            pathlock: PathLockConfig {
                provider: "postgres".into(),
                service_name: Some(namespace.clone()),
                postgres_dsn_env: Some("OV_TEST_PG_SCHEMA_RUNTIME_DSN".into()),
                ..PathLockConfig::default()
            },
            ..RagfsConfig::default()
        };
        let first = build_default_stack(config()).await.unwrap();
        let held = first
            .pathlock_manager
            .acquire_tree("/shared", Duration::ZERO, None)
            .await
            .unwrap();
        // Reinitialization must preserve the existing lease.
        let second = build_default_stack(config()).await.unwrap();
        assert!(second
            .pathlock_manager
            .acquire_exact("/shared/child", Duration::ZERO, None)
            .await
            .is_err());
        first.pathlock_manager.refresh(&held).await.unwrap();
        first.pathlock_manager.release(&held).await.unwrap();
        let held = second
            .pathlock_manager
            .acquire_exact("/shared/child", Duration::ZERO, None)
            .await
            .unwrap();
        second.pathlock_manager.release(&held).await.unwrap();
    }

    #[test]
    #[ignore = "requires separate OV_TEST_PG_SCHEMA_ADMIN_DSN and OV_TEST_PG_SCHEMA_RUNTIME_DSN"]
    fn provisioned_schema_rejects_missing_and_incompatible_objects() {
        let (mut admin, runtime_role) = provisioned_schema();
        let set_role = format!("SET LOCAL ROLE \"{}\"", runtime_role.replace('"', "\"\""));
        let legacy_sql = r#"
            DROP TABLE public.ov_pathlock_tokens;
            CREATE TABLE public.ov_pathlock_tokens (
                namespace TEXT COLLATE "C" NOT NULL,
                path TEXT COLLATE "C" NOT NULL,
                owner TEXT NOT NULL,
                time_ns TEXT COLLATE "C" NOT NULL CHECK(length(time_ns)=39),
                token TEXT NOT NULL,
                PRIMARY KEY(namespace,path)
            );
            CREATE INDEX ov_pathlock_expiry ON public.ov_pathlock_tokens(namespace,time_ns);
        "#;
        for (mutation, expected_error) in [
            ("DROP INDEX public.ov_pathlock_lookup", "migration"),
            ("DROP FUNCTION public.path_prefix_2048(text) CASCADE", "migration"),
            (legacy_sql, "migration"),
            (
                "DROP INDEX public.ov_pathlock_lookup;
                 CREATE INDEX ov_pathlock_lookup ON public.ov_pathlock_tokens(md5(path),md5(namespace))",
                "Incompatible",
            ),
            (
                "DROP INDEX public.ov_pathlock_lookup;
                 CREATE INDEX ov_pathlock_lookup ON public.ov_pathlock_tokens(md5(namespace),md5(path))
                 WHERE owner='partial'",
                "Incompatible",
            ),
            (
                "ALTER TABLE public.ov_pathlock_tokens ALTER COLUMN id DROP DEFAULT",
                "Incompatible",
            ),
            (
                "ALTER TABLE public.ov_pathlock_tokens ALTER COLUMN time_ns TYPE TEXT COLLATE \"default\"",
                "Incompatible",
            ),
            (
                "CREATE OR REPLACE FUNCTION public.path_prefix_2048(text) RETURNS bytea
                 LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS 'SELECT convert_to($1, ''UTF8'')'",
                "Incompatible",
            ),
            (
                "DROP FUNCTION public.ov_pathlock_acquire(text,jsonb,text[],text,text,text,text,text)",
                "migration",
            ),
            (
                "CREATE OR REPLACE FUNCTION public.ov_pathlock_parse(p_token text) RETURNS jsonb
                 LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS 'SELECT ''{}''::jsonb'",
                "Incompatible",
            ),
        ] {
            let mut tx = admin.transaction().unwrap();
            tx.batch_execute(SET_TIMEOUTS).unwrap();
            tx.batch_execute(mutation).unwrap();
            tx.batch_execute(&set_role).unwrap();
            let error = initialize_schema(&mut tx).unwrap_err().to_string();
            assert!(error.contains(expected_error), "{mutation}: {error}");
            // In particular, do not continue after a DDL permission error.
            tx.rollback().unwrap();
        }
        for (mutation, preserve_lease) in [
            ("DROP INDEX public.ov_pathlock_subtree_prefix_2048", true),
            (legacy_sql, true),
            (
                "DROP TABLE public.ov_pathlock_tokens; DROP FUNCTION public.path_prefix_2048(text)",
                false,
            ),
        ] {
            let mut tx = admin.transaction().unwrap();
            tx.batch_execute(SET_TIMEOUTS).unwrap();
            tx.batch_execute(mutation).unwrap();
            if preserve_lease {
                tx.batch_execute(
                    "INSERT INTO public.ov_pathlock_tokens(namespace,path,owner,time_ns,token)
                     VALUES ('schema-test','/held','owner',repeat('0',39),'preserved')",
                )
                .unwrap();
            }
            initialize_schema(&mut tx).unwrap();
            initialize_schema(&mut tx).unwrap();
            assert_eq!(inspect_schema(&mut tx).unwrap(), SchemaState::Ready);
            if preserve_lease {
                assert_eq!(
                    tx.query_one(
                        "SELECT token FROM public.ov_pathlock_tokens WHERE namespace='schema-test' AND path='/held'",
                        &[],
                    ).unwrap().get::<_, String>(0),
                    "preserved"
                );
            }
            tx.rollback().unwrap();
        }
    }

    #[test]
    #[ignore = "requires OV_TEST_PG_DSN"]
    fn schema_initialization_and_legacy_migration_preserve_records() {
        let dsn = std::env::var("OV_TEST_PG_DSN").unwrap();
        // Use session-local tables: migration tests must not replace the shared
        // integration-test table or interfere with other running providers.
        let sql = INITIALIZE_SCHEMA.replace("public.", "pg_temp.");
        for schema in ["fresh", "legacy", "uuid"] {
            let legacy = schema == "legacy";
            let mut client = Client::connect(&dsn, postgres::NoTls).unwrap();
            let mut tx = client.transaction().unwrap();
            if legacy {
                tx.batch_execute(
                    r#"CREATE TEMP TABLE ov_pathlock_tokens (
                        namespace TEXT COLLATE "C" NOT NULL,
                        path TEXT COLLATE "C" NOT NULL,
                        owner TEXT NOT NULL,
                        time_ns TEXT COLLATE "C" NOT NULL CHECK(length(time_ns)=39),
                        token TEXT NOT NULL,
                        PRIMARY KEY(namespace,path)
                    );
                    CREATE INDEX ov_pathlock_expiry ON ov_pathlock_tokens(namespace,time_ns);
                    INSERT INTO ov_pathlock_tokens VALUES
                        ('old','/held','owner',repeat('0',39),'preserved');"#,
                )
                .unwrap();
                tx.batch_execute("SAVEPOINT migration_failure").unwrap();
                assert!(tx.batch_execute(&format!("{sql} SELECT 1/0;")).is_err());
                tx.batch_execute("ROLLBACK TO SAVEPOINT migration_failure")
                    .unwrap();
                assert_eq!(
                    tx.query_one(
                        "SELECT token FROM pg_temp.ov_pathlock_tokens
                         WHERE namespace='old' AND path='/held'",
                        &[],
                    )
                    .unwrap()
                    .get::<_, String>(0),
                    "preserved"
                );
                assert_eq!(
                    tx.query_one(
                        "SELECT count(*) FROM pg_attribute
                         WHERE attrelid='pg_temp.ov_pathlock_tokens'::regclass
                         AND attname='id' AND NOT attisdropped",
                        &[],
                    )
                    .unwrap()
                    .get::<_, i64>(0),
                    0
                );
                assert!(tx
                    .query_one(
                        "SELECT to_regprocedure('pg_temp.path_prefix_2048(text)') IS NULL",
                        &[],
                    )
                    .unwrap()
                    .get::<_, bool>(0));
            }
            if schema == "uuid" {
                let old_sql = sql
                    .split("CREATE INDEX IF NOT EXISTS ov_pathlock_subtree_prefix_2048")
                    .next()
                    .unwrap();
                tx.batch_execute(old_sql).unwrap();
                tx.batch_execute(
                    "INSERT INTO pg_temp.ov_pathlock_tokens(namespace,path,owner,time_ns,token)
                     VALUES ('old','/held','owner',repeat('0',39),'preserved')",
                )
                .unwrap();
            }
            tx.batch_execute(&sql).unwrap();
            if schema != "fresh" {
                let row = tx
                    .query_one(
                        "SELECT id::text,token FROM pg_temp.ov_pathlock_tokens
                     WHERE namespace='old' AND path='/held'",
                        &[],
                    )
                    .unwrap();
                let id: String = row.get(0);
                assert_eq!(row.get::<_, String>(1), "preserved");
                tx.batch_execute(&sql).unwrap();
                let row = tx
                    .query_one(
                        "SELECT id::text,token FROM pg_temp.ov_pathlock_tokens
                     WHERE namespace='old' AND path='/held'",
                        &[],
                    )
                    .unwrap();
                assert_eq!(row.get::<_, String>(0), id);
                assert_eq!(row.get::<_, String>(1), "preserved");
            } else {
                tx.batch_execute(&sql).unwrap();
            }
            let indexes = tx
                .query(
                    "SELECT indexdef FROM pg_indexes
                 WHERE schemaname=(SELECT nspname FROM pg_namespace
                     WHERE oid=pg_my_temp_schema()) AND tablename='ov_pathlock_tokens'",
                    &[],
                )
                .unwrap();
            assert_eq!(indexes.len(), 4);
            assert!(indexes
                .iter()
                .any(|row| { row.get::<_, String>(0).contains("path_prefix_2048(path)") }));
            assert!(indexes.iter().all(|row| {
                let definition: String = row.get(0);
                !definition.contains("USING btree (namespace,")
                    && !definition.contains("USING btree (path)")
            }));
            let utf8 = format!("/{}", "😀".repeat(800));
            let prefix: Vec<u8> = tx
                .query_one("SELECT pg_temp.path_prefix_2048($1)", &[&utf8])
                .unwrap()
                .get(0);
            assert_eq!(prefix, utf8.as_bytes()[..2048]);
            assert!(std::str::from_utf8(&prefix).is_err());
            tx.batch_execute("SET LOCAL client_encoding = 'LATIN1'")
                .unwrap();
            let alternate: Vec<u8> = tx
                .query_one(
                    "SELECT pg_temp.path_prefix_2048('/' || repeat(chr(128512),800))",
                    &[],
                )
                .unwrap()
                .get(0);
            assert_eq!(alternate, prefix);
            // Rollback removes the temporary schema objects and all test rows.
            tx.rollback().unwrap();
        }
    }
}
