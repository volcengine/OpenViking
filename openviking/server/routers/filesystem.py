# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Filesystem endpoints for OpenViking HTTP Server."""

from typing import Any, Literal, Optional

from fastapi import APIRouter, Body, Depends, Query
from pydantic import BaseModel, ConfigDict, Field, StrictBool, model_validator

from openviking.core.namespace import canonical_user_root
from openviking.core.path_variables import resolve_path_variables
from openviking.core.uri_validation import validate_request_viking_uri
from openviking.pyagfs.exceptions import AGFSClientError, AGFSNotFoundError
from openviking.server.auth import get_request_context
from openviking.server.dependencies import get_service
from openviking.server.error_mapping import map_exception
from openviking.server.identity import RequestContext
from openviking.server.models import ListingResponse, Response
from openviking.server.routers.content import SetTagsRequest
from openviking.server.routers.content import set_tags as content_set_tags
from openviking.server.skill_history import reject_generic_skill_mutation
from openviking.server.telemetry import run_operation
from openviking.storage.acl import AclSpec
from openviking.storage.vector_ids import is_vector_record_id
from openviking.telemetry import TelemetryRequest
from openviking_cli.exceptions import InvalidArgumentError, NotFoundError, OpenVikingError

router = APIRouter(prefix="/api/v1/fs", tags=["filesystem"])


def _reject_managed_tools_uri(
    operation: str,
    uris: list[str],
    ctx: RequestContext,
) -> None:
    roots = ("viking://agent/tools", f"{canonical_user_root(ctx)}/tools")
    for uri in uris:
        if any(uri == root or uri.startswith(f"{root}/") for root in roots):
            raise InvalidArgumentError(
                f"{operation} is not allowed under managed MCP tools directories; "
                "use 'ov mcps' instead"
            )


@router.get("/ls")
async def ls(
    uri: str = Query(..., description="File or directory Viking URI"),
    simple: bool = Query(False, description="Return only relative path list"),
    recursive: bool = Query(False, description="List all subdirectories recursively"),
    output: str = Query("agent", description="Output format: original or agent"),
    abs_limit: int = Query(256, description="Abstract limit (only for agent output)"),
    # Legacy compatibility aliases; prefer extra_fields=["abstract", "overview", "tags"].
    include_abstract: Optional[bool] = Query(
        None,
        deprecated=True,
        description="Deprecated compatibility parameter; prefer extra_fields=['abstract'].",
    ),
    include_overview: Optional[bool] = Query(
        None,
        deprecated=True,
        description="Deprecated compatibility parameter; prefer extra_fields=['overview'].",
    ),
    overview_limit: int = Query(4000, ge=1, description="Maximum overview length"),
    show_all_hidden: bool = Query(False, description="List all hidden files, like -a"),
    node_limit: int = Query(1000, description="Maximum number of nodes to list"),
    offset: int = Query(0, ge=0, description="Number of visible nodes to skip"),
    limit: Optional[int] = Query(None, ge=1, description="Alias for node_limit"),
    sort_by: Optional[Literal["name", "mtime"]] = Query(
        None,
        description="Sort directory and file groups before applying node_limit",
    ),
    sort_order: Literal["asc", "desc"] = Query("asc", description="Sort direction"),
    extra_fields: Optional[list[str]] = Query(
        None,
        description="Extra fields to include: locked, id, count, abstract, overview, tags, metadata",
    ),
    tags: list[str] | None = Query(None, description="Only include entries matching all k=v tags"),
    include_tags: bool = Query(
        False,
        deprecated=True,
        description="Deprecated compatibility parameter; prefer extra_fields=['tags'].",
    ),
    _ctx: RequestContext = Depends(get_request_context),
):
    """List a directory's children or return the file itself."""
    service = get_service()
    actual_node_limit = limit if limit is not None else node_limit
    # Resolve path variables
    uri = validate_request_viking_uri(resolve_path_variables(uri), _ctx)
    try:
        page = await service.fs.ls(
            uri,
            ctx=_ctx,
            recursive=recursive,
            simple=simple,
            output=output,
            abs_limit=abs_limit,
            include_abstract=include_abstract,
            include_overview=include_overview,
            overview_limit=overview_limit,
            show_all_hidden=show_all_hidden,
            node_limit=actual_node_limit,
            offset=offset,
            sort_by=sort_by,
            sort_order=sort_order,
            extra_fields=extra_fields,
            tags=tags,
            include_tags=include_tags,
        )
    except AGFSNotFoundError:
        raise NotFoundError(uri, "file")
    except AGFSClientError as e:
        mapped = map_exception(e, resource=uri, resource_type="file")
        if mapped is not None:
            raise mapped from e
        raise
    return ListingResponse(status="ok", result=page.entries, has_more=page.has_more)


@router.get("/tree")
async def tree(
    uri: str = Query(..., description="File or directory Viking URI"),
    output: str = Query("agent", description="Output format: original or agent"),
    abs_limit: int = Query(256, description="Maximum returned abstract length"),
    # Legacy compatibility aliases; prefer extra_fields=["abstract", "overview", "tags"].
    include_abstract: Optional[bool] = Query(
        None,
        deprecated=True,
        description="Deprecated compatibility parameter; prefer extra_fields=['abstract'].",
    ),
    include_overview: Optional[bool] = Query(
        None,
        deprecated=True,
        description="Deprecated compatibility parameter; prefer extra_fields=['overview'].",
    ),
    overview_limit: int = Query(4000, ge=1, description="Maximum overview length"),
    show_all_hidden: bool = Query(False, description="List all hidden files, like -a"),
    directories_only: bool = Query(False, description="Only include directory entries"),
    node_limit: int = Query(1000, description="Maximum number of nodes to list"),
    offset: int = Query(0, ge=0, description="Number of visible nodes to skip"),
    limit: Optional[int] = Query(None, ge=1, description="Alias for node_limit"),
    level_limit: int = Query(3, description="Maximum depth level to traverse"),
    extra_fields: Optional[list[str]] = Query(
        None,
        description="Extra fields to include: locked, id, count, abstract, overview, tags, metadata",
    ),
    tags: list[str] | None = Query(None, description="Only include entries matching all k=v tags"),
    include_tags: bool = Query(
        False,
        deprecated=True,
        description="Deprecated compatibility parameter; prefer extra_fields=['tags'].",
    ),
    _ctx: RequestContext = Depends(get_request_context),
):
    """List directory descendants or return a file as a single-node tree."""
    service = get_service()
    actual_node_limit = limit if limit is not None else node_limit
    # Resolve path variables
    uri = validate_request_viking_uri(resolve_path_variables(uri), _ctx)
    try:
        page = await service.fs.tree(
            uri,
            ctx=_ctx,
            output=output,
            abs_limit=abs_limit,
            include_abstract=include_abstract,
            include_overview=include_overview,
            overview_limit=overview_limit,
            show_all_hidden=show_all_hidden,
            directories_only=directories_only,
            node_limit=actual_node_limit,
            level_limit=level_limit,
            offset=offset,
            extra_fields=extra_fields,
            tags=tags,
            include_tags=include_tags,
        )
    except AGFSNotFoundError:
        raise NotFoundError(uri, "file")
    except AGFSClientError as e:
        mapped = map_exception(e, resource=uri, resource_type="file")
        if mapped is not None:
            raise mapped from e
        raise
    return ListingResponse(status="ok", result=page.entries, has_more=page.has_more)


@router.get("/stat")
async def stat(
    uri: str = Query(..., description="Viking URI or vector record id (32-char hex)"),
    counts: bool = Query(
        False, description="Include per-level vector counts (L0/L1/L2) for directories"
    ),
    _ctx: RequestContext = Depends(get_request_context),
):
    """Get resource status."""
    service = get_service()
    # If the argument is a raw 32-hex vector record id, skip URI validation
    # (id lookup + access check happens inside VikingFS.stat).
    if is_vector_record_id(uri):
        resolved = uri
    else:
        resolved = validate_request_viking_uri(resolve_path_variables(uri), _ctx)
    try:
        extra_fields = ["id", "counts", "locked"] if counts else ["id", "count", "locked"]
        result = await service.fs.stat(resolved, ctx=_ctx, extra_fields=extra_fields, refresh=True)
        # URI requests use the canonical validated URI. ID requests are resolved
        # inside VikingFS, which returns the corresponding canonical URI.
        response_uri = result.get("uri", resolved)
        payload = {**result, "uri": response_uri}
        return Response(status="ok", result=payload)
    except AGFSNotFoundError:
        raise NotFoundError(uri, "file")
    except AGFSClientError as e:
        mapped = map_exception(e, resource=uri, resource_type="file")
        if mapped is not None:
            raise mapped from e
        raise
    except Exception as exc:
        mapped = map_exception(exc, resource=uri)
        if mapped is not None:
            raise mapped from exc
        raise


@router.get("/attrs")
async def attrs(
    uri: str = Query(..., description="Viking URI"),
    _ctx: RequestContext = Depends(get_request_context),
):
    """Get logical extended attributes for one URI."""
    service = get_service()
    resolved = validate_request_viking_uri(resolve_path_variables(uri), _ctx)
    try:
        result = await service.fs.attrs(resolved, ctx=_ctx)
        return Response(status="ok", result=result)
    except AGFSNotFoundError:
        raise NotFoundError(uri, "file")
    except AGFSClientError as e:
        mapped = map_exception(e, resource=uri, resource_type="file")
        if mapped is not None:
            raise mapped from e
        raise
    except Exception as exc:
        mapped = map_exception(exc, resource=uri)
        if mapped is not None:
            raise mapped from exc
        raise


@router.post("/attrs/set_tags")
async def attrs_set_tags(
    request: SetTagsRequest = Body(...),
    _ctx: RequestContext = Depends(get_request_context),
):
    """Set explicit k=v retrieval tags metadata for a file or directory."""
    return await content_set_tags(request, _ctx)


class UpdateMetadataRequest(BaseModel):
    """Update non-indexed external metadata for one or more files/directories.

    Metadata is not indexed and does not support retrieval filtering; use ``tags``
    when filterable attributes are needed. Top-level ``__*`` keys
    are reserved for internal read-only metadata.
    """

    model_config = ConfigDict(extra="forbid")

    uri: str | list[str]
    metadata: dict[str, Any] | None = Field(
        default=None,
        description=(
            "Non-indexed JSON object attached to the node (max 32KB; not filterable — "
            "use tags for filtering). Top-level '__*' keys are reserved."
        ),
    )
    mode: Literal["merge", "replace", "clear"] = "merge"
    recursive: bool = False
    telemetry: TelemetryRequest = False


@router.patch("/attrs/metadata")
async def attrs_update_metadata(
    request: UpdateMetadataRequest = Body(...),
    _ctx: RequestContext = Depends(get_request_context),
):
    """Update non-indexed external metadata for one URI or a batch of URIs."""
    service = get_service()
    is_single = isinstance(request.uri, str)
    raw_uris = [request.uri] if is_single else list(request.uri)

    async def _update():
        if is_single:
            resolved = validate_request_viking_uri(resolve_path_variables(raw_uris[0]), _ctx)
            result = await service.fs.batch_set_metadata(
                uris=[resolved],
                metadata=request.metadata,
                mode=request.mode,
                recursive=request.recursive,
                ctx=_ctx,
            )
            if result["failed"]:
                error = result["failed"][0]["error"]
                raise OpenVikingError(error["message"], code=error["code"])
            return result["items"][0]
        return await service.fs.batch_set_metadata(
            uris=raw_uris,
            metadata=request.metadata,
            mode=request.mode,
            recursive=request.recursive,
            ctx=_ctx,
        )

    execution = await run_operation(
        operation="fs.attrs.update_metadata",
        telemetry=request.telemetry,
        fn=_update,
    )
    return Response(
        status="ok",
        result=execution.result,
        telemetry=execution.telemetry,
    ).model_dump(exclude_none=True)


class MkdirRequest(BaseModel):
    """Request model for mkdir."""

    uri: str
    description: Optional[str] = None
    acl: AclSpec | None = None
    as_item: StrictBool = False
    item_attrs: Optional[dict[str, str]] = None
    metadata: Optional[dict[str, Any]] = Field(
        default=None,
        description=(
            "Non-indexed external metadata for the directory (max 32KB; not filterable — "
            "use tags for filtering). Top-level '__*' keys are reserved."
        ),
    )

    @model_validator(mode="before")
    @classmethod
    def reject_external_item_identity(cls, value: Any) -> Any:
        if (
            isinstance(value, dict)
            and value.get("as_item") is True
            and {"item_uuid", "item_uuids"}.intersection(value)
        ):
            raise ValueError("item_uuid and item_uuids are generated by the server")
        return value


@router.post("/mkdir")
async def mkdir(
    request: MkdirRequest,
    _ctx: RequestContext = Depends(get_request_context),
):
    """Create directory."""
    service = get_service()
    # Resolve path variables
    uri = validate_request_viking_uri(resolve_path_variables(request.uri), _ctx)
    _reject_managed_tools_uri("mkdir", [uri], _ctx)
    reject_generic_skill_mutation(uri, "mkdir")
    try:
        options: dict[str, Any] = {}
        if request.acl is not None:
            options["acl"] = request.acl
        if request.as_item:
            options["as_item"] = True
        if "item_attrs" in request.model_fields_set:
            options["item_attrs"] = request.item_attrs
        if request.metadata is not None:
            options["metadata"] = request.metadata
        declaration = await service.fs.mkdir(
            uri,
            ctx=_ctx,
            description=request.description,
            **options,
        )
    except AGFSClientError as e:
        mapped = map_exception(e, resource=uri, resource_type="file")
        if mapped is not None:
            raise mapped from e
        raise
    result = {"uri": uri}
    if request.as_item and declaration is not None:
        result.update(declaration)
    return Response(status="ok", result=result)


@router.delete("")
async def rm(
    uri: str = Query(..., description="Viking URI"),
    recursive: bool = Query(False, description="Remove recursively"),
    wait: bool = Query(False, description="Confirm that the deletion task has completed"),
    timeout: Optional[float] = Query(
        None,
        deprecated=True,
        description="Deprecated compatibility parameter; accepted and ignored.",
    ),
    _ctx: RequestContext = Depends(get_request_context),
):
    """Remove resource."""
    service = get_service()
    # Resolve path variables
    uri = validate_request_viking_uri(resolve_path_variables(uri), _ctx)
    _reject_managed_tools_uri("rm", [uri], _ctx)
    reject_generic_skill_mutation(uri, "rm")
    try:
        result = await service.fs.rm(uri, ctx=_ctx, recursive=recursive, wait=wait)
    except AGFSNotFoundError:
        raise NotFoundError(uri, "file")
    except AGFSClientError as e:
        mapped = map_exception(e, resource=uri, resource_type="file")
        if mapped is not None:
            raise mapped from e
        raise
    except Exception as exc:
        mapped = map_exception(exc, resource=uri)
        if mapped is not None:
            raise mapped from exc
        raise
    # Build response with uri and estimated_deleted_count
    response_result = {"uri": uri}
    if isinstance(result, dict) and "estimated_deleted_count" in result:
        response_result["estimated_deleted_count"] = result["estimated_deleted_count"]
    if isinstance(result, dict) and "semantic_root_uri" in result:
        response_result["semantic_root_uri"] = result["semantic_root_uri"]
    if isinstance(result, dict) and "semantic_status" in result:
        response_result["semantic_status"] = result["semantic_status"]
    if isinstance(result, dict) and "queue_status" in result:
        response_result["queue_status"] = result["queue_status"]
    if isinstance(result, dict) and "task_id" in result:
        response_result["task_id"] = result["task_id"]
    return Response(status="ok", result=response_result)


class MvRequest(BaseModel):
    """Request model for mv."""

    from_uri: str
    to_uri: str


class CpRequest(BaseModel):
    """Request model for cp."""

    from_uri: str
    to_uri: str
    recursive: bool = False


@router.post("/cp")
async def cp(
    request: CpRequest,
    _ctx: RequestContext = Depends(get_request_context),
):
    """Copy a file or directory together with its vector records."""
    service = get_service()
    from_uri = validate_request_viking_uri(
        resolve_path_variables(request.from_uri), _ctx, field_name="from_uri"
    )
    to_uri = validate_request_viking_uri(
        resolve_path_variables(request.to_uri), _ctx, field_name="to_uri"
    )
    _reject_managed_tools_uri("cp", [from_uri, to_uri], _ctx)
    reject_generic_skill_mutation(to_uri, "cp")
    try:
        result = await service.fs.cp(
            from_uri,
            to_uri,
            recursive=request.recursive,
            ctx=_ctx,
        )
    except AGFSNotFoundError:
        raise NotFoundError(from_uri, "file")
    except AGFSClientError as exc:
        mapped = map_exception(exc, resource=from_uri, resource_type="file")
        if mapped is not None:
            raise mapped from exc
        raise
    except Exception as exc:
        mapped = map_exception(exc, resource=from_uri)
        if mapped is not None:
            raise mapped from exc
        raise

    response_result = dict(result or {})
    response_result.setdefault("from", from_uri)
    response_result.setdefault("to", to_uri)
    response_result.setdefault("recursive", request.recursive)
    return Response(status="ok", result=response_result)


@router.post("/mv")
async def mv(
    request: MvRequest,
    _ctx: RequestContext = Depends(get_request_context),
):
    """Move resource."""
    service = get_service()
    # Resolve path variables
    from_uri = validate_request_viking_uri(
        resolve_path_variables(request.from_uri), _ctx, field_name="from_uri"
    )
    to_uri = validate_request_viking_uri(
        resolve_path_variables(request.to_uri), _ctx, field_name="to_uri"
    )
    _reject_managed_tools_uri("mv", [from_uri, to_uri], _ctx)
    reject_generic_skill_mutation(from_uri, "mv")
    reject_generic_skill_mutation(to_uri, "mv")
    try:
        await service.fs.mv(from_uri, to_uri, ctx=_ctx)
    except AGFSNotFoundError:
        raise NotFoundError(from_uri, "file")
    except AGFSClientError as e:
        mapped = map_exception(e, resource=from_uri, resource_type="file")
        if mapped is not None:
            raise mapped from e
        raise
    except Exception as exc:
        mapped = map_exception(exc, resource=from_uri)
        if mapped is not None:
            raise mapped from exc
        raise
    return Response(status="ok", result={"from": from_uri, "to": to_uri})
