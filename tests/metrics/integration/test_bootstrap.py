# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from __future__ import annotations

import re
from types import SimpleNamespace

import pytest

import openviking.metrics.bootstrap as bootstrap
from openviking.metrics import global_api
from openviking.metrics.account_dimension import (
    configure_metric_account_dimension,
    reset_metric_account_dimension,
)
from openviking.metrics.collectors.resource import ResourceIngestionCollector
from openviking.metrics.core.registry import MetricRegistry
from openviking.metrics.datasources.base import EventMetricDataSource
from openviking.metrics.datasources.resource import ResourceIngestionEventDataSource
from openviking.metrics.exporters import otel
from openviking.metrics.exporters.prometheus import PrometheusExporter
from openviking.observability.events import try_publish_event
from openviking.server.config import ServerConfig


@pytest.mark.asyncio
async def test_default_collectors_publish_readiness_without_feedback(
    registry, render_prometheus, configured_cluster
):
    manager = bootstrap.create_default_collector_manager(
        app=SimpleNamespace(state=SimpleNamespace()),
        service=SimpleNamespace(initialized=True, _config=configured_cluster),
    )

    await manager.refresh_all(registry, deadline_seconds=2.0)

    text = render_prometheus(registry)
    assert 'openviking_service_readiness{valid="1"} 1.0' in text
    assert 'openviking_api_key_manager_readiness{valid="1"} 0.0' in text
    assert "openviking_storage_readiness{" in text
    assert "openviking_feedback_" not in text


@pytest.mark.parametrize("service", [None, SimpleNamespace(initialized=True)])
def test_metrics_without_exporters_skips_collectors_and_supports_otlp(monkeypatch, service):
    from opentelemetry.exporter.otlp.proto.common.metrics_encoder import encode_metrics

    def missing_config():
        raise FileNotFoundError("metrics initialization must not load business config")

    def unused_collectors(**kwargs):
        raise AssertionError("disabled exporters must not construct resource collectors")

    monkeypatch.setattr(bootstrap, "get_openviking_config", missing_config)
    monkeypatch.setattr(global_api, "create_default_collector_manager", unused_collectors)
    config = ServerConfig()
    config.observability.metrics.enabled = True
    config.observability.metrics.exporters.prometheus.enabled = False
    config.observability.metrics.exporters.otel.enabled = False
    try:
        global_api.init_metrics_from_server_config(config, service=service)
        registry = global_api.get_metrics_registry()
        registry.inc_counter("dependency_probe", amount=2)
        registry.set_gauge("dependency_gauge", 3)
        registry.observe_histogram("dependency_histogram", 0.5)
        try_publish_event(
            "queue.processed",
            {
                "queue": "Embedding",
                "outcome": "success",
                "process_duration_seconds": 0.1,
                "end_to_end_duration_seconds": 0.2,
            },
        )
        modern = encode_metrics(registry.collect())
        metrics = {
            metric.name: metric
            for resource in modern.resource_metrics
            for scope in resource.scope_metrics
            for metric in scope.metrics
        }
        assert metrics["dependency_probe"].sum.data_points[0].as_double == 2
        assert metrics["dependency_gauge"].gauge.data_points[0].as_double == 3
        assert metrics["dependency_histogram"].histogram.data_points[0].count == 1
        assert (
            metrics["openviking_queue_process_duration_seconds"].histogram.data_points[0].count == 1
        )
        assert type(modern).FromString(modern.SerializeToString()) == modern
    finally:
        global_api.shutdown_metrics()


def test_enabled_exporter_requires_resource_configuration(monkeypatch):
    def missing_config():
        raise FileNotFoundError("no business configuration")

    monkeypatch.setattr(bootstrap, "get_openviking_config", missing_config)
    config = ServerConfig()
    config.observability.metrics.enabled = True
    try:
        with pytest.raises(FileNotFoundError, match="no business configuration"):
            global_api.init_metrics_from_server_config(config)
    finally:
        global_api.shutdown_metrics()


@pytest.mark.asyncio
@pytest.mark.parametrize("prometheus,otlp", [(True, False), (False, True), (True, True)])
async def test_enabled_exporters_refresh_default_collectors(
    monkeypatch, configured_cluster, prometheus, otlp
):
    sent = []

    class SDKTransport:
        def __init__(self, **kwargs):
            pass

        def export(self, data, **kwargs):
            sent.append(data)

        def shutdown(self):
            pass

    monkeypatch.setattr(otel, "GrpcExporter", SDKTransport)
    config = ServerConfig()
    config.observability.metrics.enabled = True
    config.observability.metrics.exporters.prometheus.enabled = prometheus
    config.observability.metrics.exporters.otel.enabled = otlp
    app = SimpleNamespace(state=SimpleNamespace())
    service = SimpleNamespace(initialized=True, _config=configured_cluster)
    try:
        global_api.init_metrics_from_server_config(config, app=app, service=service)
        exporters = app.state.metrics_exporters
        assert len(exporters) == int(prometheus) + int(otlp)
        assert len({id(exporter._collector_manager) for exporter in exporters}) == 1
        for exporter in exporters:
            result = await exporter.export()
            if isinstance(exporter, PrometheusExporter):
                assert 'openviking_service_readiness{valid="1"} 1.0' in result
            else:
                metrics = {
                    metric.name: metric
                    for resource in sent[-1].resource_metrics
                    for scope in resource.scope_metrics
                    for metric in scope.metrics
                }
                assert metrics["openviking_service_readiness"].data.data_points[0].value == 1
    finally:
        await global_api.shutdown_metrics_async(app=app)


@pytest.mark.asyncio
@pytest.mark.parametrize("vectors", [False, True])
@pytest.mark.parametrize("vlm", [False, True])
async def test_bound_service_resources_control_collectors(monkeypatch, registry, vectors, vlm):
    def missing_config():
        raise FileNotFoundError("use the service configuration")

    async def health_check():
        return True

    async def count(**kwargs):
        return 7

    monkeypatch.setattr(bootstrap, "get_openviking_config", missing_config)
    service = SimpleNamespace(
        initialized=True,
        _vikingdb_manager=SimpleNamespace(
            collection_name="metrics-test", health_check=health_check, count=count
        ),
        _config=SimpleNamespace(
            storage=SimpleNamespace(vectordb=SimpleNamespace() if vectors else None),
            vlm=SimpleNamespace(model="test-model" if vlm else ""),
        ),
    )
    manager = bootstrap.create_default_collector_manager(service=service)
    await manager.refresh_all(registry, deadline_seconds=2.0)
    text = PrometheusExporter(registry=registry).render()
    assert ("openviking_vikingdb_collection_health{" in text) is vectors
    assert ("openviking_retrieval_backend_readiness{" in text) is vectors
    assert ("openviking_model_provider_readiness{" in text) is vlm


def test_create_default_collector_manager_propagates_construction_failures(
    monkeypatch, configured_cluster
):
    def _boom():
        raise RuntimeError("cannot init datasource")

    monkeypatch.setattr(bootstrap, "QueuePipelineStateDataSource", _boom)
    with pytest.raises(RuntimeError, match="cannot init datasource"):
        bootstrap.create_default_collector_manager(app=None, service=None)


def test_resource_ingestion_event_datasource_can_drive_resource_ingestion_collector(monkeypatch):
    registry = MetricRegistry()
    collector = ResourceIngestionCollector()

    configure_metric_account_dimension(
        enabled=True,
        metric_allowlist={
            ResourceIngestionCollector.IMPORTS_TOTAL,
            ResourceIngestionCollector.STAGE_TOTAL,
            ResourceIngestionCollector.STAGE_DURATION_SECONDS,
            ResourceIngestionCollector.WAIT_DURATION_SECONDS,
        },
        max_active_accounts=10,
    )

    def _emit(event_name: str, payload: dict) -> None:
        collector.receive(event_name, payload, registry)

    monkeypatch.setattr(EventMetricDataSource, "_emit", staticmethod(_emit), raising=False)

    ResourceIngestionEventDataSource.record_import(
        pipeline="connector",
        source_type="repository",
        account_id="acct-resource",
    )
    ResourceIngestionEventDataSource.record_import(pipeline="connector", source_type="repository")
    ResourceIngestionEventDataSource.record_stage(stage="parse", status="ok", duration_seconds=0.01)
    ResourceIngestionEventDataSource.record_stage(
        stage="parse", status="error", duration_seconds=0.02
    )
    ResourceIngestionEventDataSource.record_stage(
        stage="parse",
        status="ok",
        duration_seconds=0.03,
        account_id="acct-resource",
    )
    ResourceIngestionEventDataSource.record_wait(
        operation="queue_processing", duration_seconds=0.03
    )
    ResourceIngestionEventDataSource.record_wait(
        operation="queue_processing",
        duration_seconds=0.04,
        account_id="acct-resource",
    )

    text = PrometheusExporter(registry=registry).render()
    assert (
        'openviking_resource_imports_total{account_id="acct-resource",'
        'pipeline="connector",source_type="repository"} 1'
    ) in text
    assert (
        'openviking_resource_imports_total{account_id="__unknown__",'
        'pipeline="connector",source_type="repository"} 1'
    ) in text
    assert (
        'openviking_resource_stage_total{account_id="__unknown__",stage="parse",status="ok"} 1'
        in text
    )
    assert (
        'openviking_resource_stage_total{account_id="__unknown__",stage="parse",status="error"} 1'
        in text
    )
    assert re.search(
        r'openviking_resource_wait_duration_seconds_count\{account_id="__unknown__",'
        r'bucket_schema="[0-9a-f]{16}",operation="queue_processing"\} 1',
        text,
    )
    assert (
        'openviking_resource_stage_total{account_id="acct-resource",stage="parse",status="ok"} 1'
        in text
    )
    assert re.search(
        r'openviking_resource_wait_duration_seconds_count\{account_id="acct-resource",'
        r'bucket_schema="[0-9a-f]{16}",operation="queue_processing"\} 1',
        text,
    )

    reset_metric_account_dimension()
