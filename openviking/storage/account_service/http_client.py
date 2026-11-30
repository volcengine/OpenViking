# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""AccountService transport with sanitized domain errors."""

from openviking.storage.internal_http import InternalStoreHTTP, ServiceError
from openviking_cli.exceptions import (
    AlreadyExistsError,
    ConflictError,
    FailedPreconditionError,
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
    UnauthenticatedError,
)


class HTTPAccountService(InternalStoreHTTP):
    @staticmethod
    def raise_service_error(error: ServiceError, status: int, mutating: bool) -> None:
        # Never surface the peer's message: it may contain credentials or tokens.
        code = error.code.lower()
        if status == 404 and code == "not_found":
            resource, kind = error.details.get("resource"), error.details.get("type")
            if isinstance(resource, str) and isinstance(kind, str) and kind:
                raise NotFoundError(resource, kind)
        if status == 409 and code == "already_exists":
            resource, kind = error.details.get("resource"), error.details.get("type")
            if isinstance(resource, str) and isinstance(kind, str) and kind:
                raise AlreadyExistsError(resource, kind)
        if status == 409 and code == "conflict":
            raise ConflictError("Account store operation conflicts with current state")
        if status == 403 and code == "permission_denied":
            raise PermissionDeniedError("Account store operation is not permitted")
        if status in {400, 422} and code == "invalid_argument":
            raise InvalidArgumentError("Invalid account store argument")
        if status in {409, 412, 422} and code == "failed_precondition":
            task_id = error.details.get("task_id")
            if task_id is None or isinstance(task_id, str):
                raise FailedPreconditionError(
                    "Account store precondition failed", details={"task_id": task_id}
                )
        if status == 401 and code == "unauthenticated":
            raise UnauthenticatedError("Active credential was revoked or replaced")
        InternalStoreHTTP.raise_service_error(error, status, mutating)
