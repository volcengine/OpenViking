# Copyright (c) 2026 Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from openviking.service.task_domain import (
    QueueWorkSummary,
    TaskRecord,
    TaskStatus,
    WorkRecord,
    WorkState,
    finalize_task,
    make_work_error,
    queue_result,
    resolve_queue_status_error_code,
    resolve_work_errors_code,
    serialize_work_errors,
    task_failure_to_error,
)


def test_make_work_error_omits_empty_optional_fields():
    assert make_work_error("m") == {"message": "m"}
    assert make_work_error("m", uri="", err_brief="") == {"message": "m"}


def test_serialize_masks_and_truncates_message_and_preserves_uri_brief():
    uri = "viking://resources/project/page.md"
    detail = "x" * 9000
    error = make_work_error("Provider rejected sk-example: " + detail, uri, "embedding_failed")
    assert serialize_work_errors([error]) == [
        {
            "message": ("Provider rejected [REDACTED]: " + detail)[:8192] + "...[truncated]",
            "uri": uri,
            "err_brief": "embedding_failed",
        },
    ]


def test_serialize_keeps_errors_under_8kib_without_truncation_marker():
    uri = "viking://resources/project/page.md"
    detail = "y" * 2000
    error = make_work_error("Provider rejected: " + detail, uri, "embedding_failed")
    assert serialize_work_errors([error]) == [
        {
            "message": "Provider rejected: " + detail,
            "uri": uri,
            "err_brief": "embedding_failed",
        },
    ]


def test_serialize_drops_empty_or_unknown():
    assert serialize_work_errors([make_work_error(""), 42]) == []


def test_queue_result_projects_mixed_entries():
    summary = QueueWorkSummary(
        error_count=2,
        errors=[
            "legacy string",
            {
                "message": "m",
                "uri": "viking://resources/r",
                "err_brief": "b",
                "code": "UNAUTHENTICATED",
                "internal": "x",
            },
        ],
    )
    result = queue_result(summary)
    assert result["error_count"] == 2
    assert result["errors"] == [
        {"message": "legacy string"},
        {
            "message": "m",
            "uri": "viking://resources/r",
            "err_brief": "b",
            "code": "UNAUTHENTICATED",
        },
    ]
    assert resolve_work_errors_code(result["errors"]) == "PROCESSING_ERROR"
    assert (
        resolve_work_errors_code(
            [
                make_work_error("e1", code="UNAUTHENTICATED"),
                make_work_error("e2", code="UNAUTHENTICATED"),
            ]
        )
        == "UNAUTHENTICATED"
    )
    assert (
        resolve_queue_status_error_code(
            {
                "Embedding": {
                    "error_count": 1,
                    "errors": [make_work_error("e1", code="UNAUTHENTICATED")],
                }
            }
        )
        == "UNAUTHENTICATED"
    )

    task = TaskRecord(task_id="t-1", task_type="add_resource", status=TaskStatus.RUNNING, result={})
    work = WorkRecord(
        work_id="w-1",
        task_id="t-1",
        queue_name="Embedding",
        state=WorkState.FAILED,
        error="auth failed",
        errors=[make_work_error("auth failed", uri="viking://resources/r", code="UNAUTHENTICATED")],
    )
    assert finalize_task(task, [work]) is True
    assert task.status is TaskStatus.FAILED
    assert task.result["code"] == "UNAUTHENTICATED"
    raised = task_failure_to_error(task)
    assert raised.code == "UNAUTHENTICATED"
    assert raised.details["task_id"] == "t-1"
    assert raised.details["errors"][0]["code"] == "UNAUTHENTICATED"
