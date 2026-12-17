# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import re

from openviking.metrics.datasources.telemetry_bridge import TelemetryBridgeEventDataSource
from openviking.metrics.datasources.vikingdb import VikingDBEventDataSource
from openviking.metrics.global_api import init_metrics_from_server_config, shutdown_metrics
from openviking.observability.events import try_publish_event
from openviking.server.config import MetricsConfig, ObservabilityConfig, ServerConfig
from openviking.storage.errors import VikingDBException


def test_business_events_reach_prometheus(registry, render_prometheus):
    init_metrics_from_server_config(
        ServerConfig(observability=ObservabilityConfig(metrics=MetricsConfig(enabled=True))),
        app=None,
        registry=registry,
    )
    try:
        try_publish_event(
            "queue.processed",
            {
                "queue": "SessionCommit",
                "outcome": "success",
                "process_duration_seconds": 3.0,
                "end_to_end_duration_seconds": 9.0,
            },
        )
        try_publish_event(
            "task.terminal",
            {
                "task_type": "session_commit",
                "status": "failed",
                "end_to_end_duration_seconds": 15.0,
                "error_code": "deadline_exceeded",
            },
        )
        text = render_prometheus(registry)
        schema = re.search(r'bucket_schema="([0-9a-f]{16})"', text).group(1)
        process_labels = (
            f'bucket_schema="{schema}",error_code="",outcome="success",queue="SessionCommit"'
        )
        e2e_labels = f'bucket_schema="{schema}",outcome="success",queue="SessionCommit"'
        assert f"openviking_queue_process_duration_seconds_count{{{process_labels}}} 1" in text
        assert f"openviking_queue_end_to_end_duration_seconds_count{{{e2e_labels}}} 1" in text
        assert (
            f'openviking_task_end_to_end_duration_seconds_count{{bucket_schema="{schema}",'
            'status="failed",task_type="session_commit"} 1' in text
        )
        assert (
            'openviking_task_error_events_total{error_code="DEADLINE_EXCEEDED",'
            'task_type="session_commit"} 1' in text
        )
        error = VikingDBException("rate limited", code="-55900461", retryable=True)
        VikingDBEventDataSource.record_operation(
            backend="vikingdb",
            access_mode="default",
            operation="drop_collection",
            duration_seconds=0.2,
            result=False,
            error=error,
        )
        VikingDBEventDataSource.record_retry(
            backend="vikingdb", operation="reindex_inventory", error=error, delay_seconds=0.25
        )
        text = render_prometheus(registry)
        assert (
            'openviking_vikingdb_operations_total{access_mode="default",backend="vikingdb",'
            'error_category="unknown",error_code="-55900461",error_source="backend",'
            'operation="drop_collection",outcome="error",retryable="true"} 1'
        ) in text
        assert (
            'openviking_vikingdb_operation_duration_seconds_count{access_mode="default",'
            f'backend="vikingdb",bucket_schema="{schema}",'
            'operation="drop_collection",outcome="error"} 1'
        ) in text
        assert (
            'openviking_vikingdb_retries_total{backend="vikingdb",error_code="-55900461",'
            'error_source="backend",operation="reindex_inventory"} 1'
        ) in text
    finally:
        shutdown_metrics()


def test_telemetry_bridge_records_operation_and_resource_metrics(registry, render_prometheus):
    init_metrics_from_server_config(
        ServerConfig(observability=ObservabilityConfig(metrics=MetricsConfig(enabled=True))),
        app=None,
        registry=registry,
    )
    try:
        TelemetryBridgeEventDataSource.record_summary(
            {
                "operation": "resource.process",
                "status": "ok",
                "duration_ms": 1200,
                "tokens": {
                    "total": 19,
                    "embedding": {"total": 5},
                    "llm": {"input": 3, "output": 7},
                    "rerank": {"total": 4},
                    "stages": {
                        "embed_query": {"embedding": {"total": 5}},
                        "vlm": {"llm": {"input": 3, "output": 7, "total": 10}},
                        "rerank": {"rerank": {"total": 4}},
                    },
                },
                "vector": {"searches": 1, "scored": 2, "passed": 2, "returned": 1, "scanned": 9},
                "memory": {
                    "extracted": 4,
                    "extract": {
                        "actions": {
                            "created": 2,
                            "merged": 1,
                            "deleted": 1,
                            "skipped": 3,
                            "failed": 1,
                        },
                        "actions_by_type": {
                            "preferences": {"created": 2, "skipped": 3},
                            "events": {"merged": 1, "deleted": 1, "failed": 1},
                        },
                    },
                },
                "semantic_nodes": {"OK": 12},
                "resource": {
                    "process": {
                        "parse": {"duration_ms": 10, "warnings_count": 1},
                        "finalize": {"duration_ms": 20},
                        "summarize": {"duration_ms": 30},
                        "duration_ms": 80,
                    },
                    "wait": {"duration_ms": 40},
                    "watch": {"duration_ms": 50},
                },
            }
        )
        text = render_prometheus(registry)
        assert (
            'openviking_operation_requests_total{account_id="__unknown__",operation="resource.process",status="ok"} 1'
            in text
        )
        assert re.search(
            r'openviking_operation_duration_seconds_count\{account_id="__unknown__",'
            r'bucket_schema="[0-9a-f]{16}",operation="resource.process",status="ok"\} 1',
            text,
        )
        for stage, token_type, count in (
            ("vlm", "llm_input", 3),
            ("vlm", "llm_output", 7),
            ("rerank", "rerank", 4),
            ("embed_query", "embedding", 5),
        ):
            assert (
                'openviking_operation_tokens_total{account_id="__unknown__",operation="resource.process",'
                f'stage="{stage}",token_type="{token_type}"}} {count}'
            ) in text
        assert 'openviking_vector_searches_total{operation="resource.process"} 1' in text
        assert (
            'openviking_memory_extracted_total{memory_type="preferences",operation="resource.process"} 2'
            in text
        )
        assert (
            'openviking_memory_extracted_total{memory_type="events",operation="resource.process"} 2'
            in text
        )
        assert (
            'openviking_memory_operations_total{action="created",memory_type="preferences",operation="resource.process",result="success"} 2'
            in text
        )
        assert (
            'openviking_memory_operations_total{action="updated",memory_type="events",operation="resource.process",result="success"} 1'
            in text
        )
        assert (
            'openviking_memory_operations_total{action="deleted",memory_type="events",operation="resource.process",result="success"} 1'
            in text
        )
        assert (
            'openviking_memory_operations_total{action="skipped",memory_type="preferences",operation="resource.process",result="skipped"} 3'
            in text
        )
        assert (
            'openviking_memory_operations_total{action="failed",memory_type="events",operation="resource.process",result="failed"} 1'
            in text
        )
        assert (
            'openviking_semantic_nodes_total{status="OK"} 12' in text
            or 'openviking_semantic_nodes_total{status="OK"} 12.0' in text
        )
        assert (
            'openviking_resource_stage_total{account_id="__unknown__",stage="parse",status="warning"} 1'
            in text
        )
        assert re.search(
            r'openviking_resource_wait_duration_seconds_count\{account_id="__unknown__",'
            r'bucket_schema="[0-9a-f]{16}",operation="resource.process"\} 1',
            text,
        )
    finally:
        shutdown_metrics(app=None)


def test_telemetry_bridge_semantic_nodes_total_is_cumulative(registry, render_prometheus):
    init_metrics_from_server_config(
        ServerConfig(observability=ObservabilityConfig(metrics=MetricsConfig(enabled=True))),
        app=None,
        registry=registry,
    )
    try:
        TelemetryBridgeEventDataSource.record_summary(
            {
                "operation": "resource.process",
                "status": "ok",
                "duration_ms": 1,
                "tokens": {"total": 1, "llm": {"input": 1, "output": 0}},
                "semantic_nodes": {"OK": 12},
            }
        )
        TelemetryBridgeEventDataSource.record_summary(
            {
                "operation": "resource.process",
                "status": "ok",
                "duration_ms": 1,
                "tokens": {"total": 1, "llm": {"input": 1, "output": 0}},
                "semantic_nodes": {"OK": 12},
            }
        )
        text = render_prometheus(registry)
        assert (
            'openviking_semantic_nodes_total{status="OK"} 24' in text
            or 'openviking_semantic_nodes_total{status="OK"} 24.0' in text
        )
    finally:
        shutdown_metrics(app=None)
