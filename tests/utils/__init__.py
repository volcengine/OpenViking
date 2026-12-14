# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import inspect
import json

import httpx

from openviking.resource.watch_types import PermissionDeniedError
from openviking.service.task_store import TaskAlreadyActive
from openviking.storage.task_service import HTTPTaskService
from openviking.storage.task_service.protocol import OPERATIONS, TaskCreationDTO, TaskRecordDTO
from openviking_cli.exceptions import ConflictError, InvalidArgumentError
from openviking_cli.utils.config.http_store_config import HTTPStoreConfig


class StoreHTTPPeer:
    """Run the existing store contracts through HTTP against their real backend."""

    def __init__(self, **stores):
        self.stores = stores

    def client(self):
        return HTTPTaskService(
            HTTPStoreConfig(base_url="http://kernel", token="library-token"),
            transport=httpx.MockTransport(self.handle),
        )

    async def handle(self, request):
        assert request.method == "POST"
        assert request.headers["Authorization"] == "Bearer library-token"
        assert "x-api-key" not in request.headers
        (domain, name), op = next(
            (key, op) for key, op in OPERATIONS.items() if op.path == request.url.path
        )
        params = op.request.model_validate_json(request.content)
        values = {key: getattr(params, key) for key in type(params).model_fields}
        if isinstance(values.get("task"), TaskRecordDTO):
            values["task"] = values["task"].to_record()
        method = getattr(self.stores[domain], name)
        positional, keyword = [], {}
        for key, param in inspect.signature(method).parameters.items():
            if param.kind == inspect.Parameter.KEYWORD_ONLY:
                keyword[key] = values[key]
            else:
                positional.append(values[key])
        try:
            result = await method(*positional, **keyword)
        except (
            TaskAlreadyActive,
            ConflictError,
            PermissionDeniedError,
            InvalidArgumentError,
            ValueError,
        ) as exc:
            status, code, details = 422, "invalid_value", {}
            if isinstance(exc, TaskAlreadyActive):
                status, code = 409, "task_already_active"
                details = {"task_type": exc.task_type, "resource_id": exc.resource_id}
            elif isinstance(exc, ConflictError):
                status, code, details = 409, "conflict", {"resource": exc.details.get("resource")}
            elif isinstance(exc, PermissionDeniedError):
                status, code = 403, "permission_denied"
            elif isinstance(exc, InvalidArgumentError):
                code = "invalid_argument"
            return httpx.Response(
                status, json={"error": {"code": code, "message": str(exc), "details": details}}
            )
        if domain == "tasks":
            if name == "create":
                result = TaskCreationDTO(
                    task=TaskRecordDTO.from_record(result.task), created=result.created
                )
            elif name == "delete_tasks":
                result = op.response.model_validate(result, from_attributes=True)
            elif name in {"get_task", "get_task_with_events", "get_durable_task"}:
                result = TaskRecordDTO.from_record(result) if result is not None else None
            elif name in {"list", "list_durable"}:
                result = [TaskRecordDTO.from_record(task) for task in result]
        return httpx.Response(
            200, json={"result": json.loads(op.response_adapter.dump_json(result))}
        )
