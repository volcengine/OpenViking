# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""A borrowed model resource and permit for one existing Embedding Work."""

from contextlib import contextmanager
from contextvars import ContextVar

current_embedding_admission = ContextVar("embedding_admission", default=None)
embedding_admission_prepared = ContextVar("embedding_admission_prepared", default=False)


@contextmanager
def bind_embedding_admission(admission):
    token = current_embedding_admission.set(admission)
    prepared = embedding_admission_prepared.set(True)
    try:
        yield
    finally:
        embedding_admission_prepared.reset(prepared)
        current_embedding_admission.reset(token)
        close = getattr(admission, "close", None)
        if close is not None:
            close()
