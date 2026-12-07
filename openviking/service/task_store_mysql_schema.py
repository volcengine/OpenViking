"""Compatibility exports for the MySQL Task/Work schema."""

from openviking.service.task_store_sql_schema import (
    TaskStoreModels,
    make_task_store_models,
    validate_table_prefix,
)

__all__ = ["TaskStoreModels", "make_task_store_models", "validate_table_prefix"]
