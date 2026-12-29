# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
ParserRouter: Route parsing requests between ParserRegistry and UnderstandingAPI.

Routing is controlled by ov.conf (OpenVikingConfig.parser_api).
"""

from pathlib import Path
from typing import TYPE_CHECKING, Optional, Union
from urllib.parse import urlparse

from openviking.observability.log_safety import safe_uri_for_log
from openviking.parse.accessors.base import LocalResource, SourceType
from openviking.parse.backend import ParserBackend, normalize_parser_backend
from openviking.parse.base import ParseResult
from openviking.parse.registry import ParserRegistry
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.utils.logger import get_logger

if TYPE_CHECKING:
    from openviking_cli.utils.config.open_viking_config import ParserApiConfig

logger = get_logger(__name__)


class ParserRouter:
    """
    ParserRouter: Route parsing to internal ParserRegistry or third-party UnderstandingAPI.

    Routing logic:
    1. Check feature flag and extension whitelist
    2. Default: ParserRegistry
    3. Matched extensions: UnderstandingAPI
    """

    def __init__(self, parser_registry: ParserRegistry):
        self._parser_registry = parser_registry
        self._understanding_api = None

    def understanding_api_enabled(self) -> bool:
        """Return whether the external parser is enabled."""
        try:
            from openviking_cli.utils.config.open_viking_config import get_openviking_config

            parser_api = getattr(get_openviking_config(), "parser_api", None)
        except Exception:
            return False
        return bool(parser_api and getattr(parser_api, "enable", False))

    def should_use_understanding_api(
        self,
        source: Union[str, Path, LocalResource],
        resolved_extension: str = "",
    ) -> bool:
        """
        Decide whether to use UnderstandingAPI.
        """
        # FeishuAccessor has already normalized proprietary content to Markdown.
        if (
            isinstance(source, LocalResource)
            and source.source_type == SourceType.FEISHU
            and source.meta.get("feishu_content_kind") != "file"
        ):
            return False

        try:
            from openviking_cli.utils.config.open_viking_config import get_openviking_config

            ov_config = get_openviking_config()
        except Exception:
            return False

        parser_api = getattr(ov_config, "parser_api", None)
        if not parser_api or not getattr(parser_api, "enable", False):
            return False

        source_path = self._extract_source_path(source)
        try:
            from openviking.parse.accessors.feishu_accessor import FeishuAccessor

            if FeishuAccessor._is_feishu_url(str(source_path)):
                return bool(getattr(parser_api, "enable_feishu_url", False))
        except Exception:
            pass

        ext = self._normalize_extension(resolved_extension) or self._extract_extension(source_path)
        extensions = getattr(parser_api, "extensions", None) or []
        return ext in extensions

    def should_use_understanding_directly(self, source: str, **kwargs) -> bool:
        from openviking.parse.understanding_api import UnderstandingAPI

        parser_backend = normalize_parser_backend(kwargs.get("parser_backend"))
        if parser_backend is ParserBackend.INTERNAL:
            return False
        forced = parser_backend is ParserBackend.UNDERSTANDING
        # Routing needs no parser credential; Account-only deployments may have
        # no Cluster key to construct a client with.
        return bool(
            (forced or self.should_use_understanding_api(source))
            and UnderstandingAPI.can_submit_url_directly(source, **kwargs)
        )

    @staticmethod
    def _normalize_extension(extension: str) -> str:
        return str(extension or "").lower().lstrip(".")

    def _extract_extension(self, source_path: Union[str, Path]) -> str:
        source = str(source_path)
        parsed = urlparse(source)
        if parsed.scheme.lower() in {"http", "https"} and parsed.netloc:
            source = parsed.path
        return Path(source).suffix.lower().lstrip(".")

    async def parse(self, source: Union[str, Path, "LocalResource"], **kwargs) -> ParseResult:
        """
        Parse with ParserRegistry or UnderstandingAPI based on the routing decision.
        """
        source_path = self._extract_source_path(source)

        parser_backend = normalize_parser_backend(kwargs.pop("parser_backend", None))

        normalized_feishu = (
            isinstance(source, LocalResource)
            and source.source_type == SourceType.FEISHU
            and source.meta.get("feishu_content_kind") != "file"
        )
        use_understanding = not normalized_feishu and (
            parser_backend is ParserBackend.UNDERSTANDING
            or (
                parser_backend is None
                and self.should_use_understanding_api(
                    source,
                    resolved_extension=str(kwargs.get("resolved_extension") or ""),
                )
            )
        )

        if use_understanding and kwargs.get("split_content") is False:
            raise InvalidArgumentError(
                "parse_mode='no_split' is not supported by the configured Understanding parser."
            )

        if use_understanding:
            if isinstance(source, LocalResource):
                kwargs["source_name"] = source.meta.get("resolved_name") or Path(source_path).name
                kwargs["resolved_extension"] = (
                    kwargs.get("resolved_extension")
                    or source.meta.get("resolved_extension")
                    or Path(source_path).suffix
                )
            logger.debug(
                "Parser selected parser=UnderstandingAPI source=%s",
                safe_uri_for_log(str(source_path)),
            )
            api = self._get_understanding_api(kwargs.pop("parser_api_config", None))
            return await api.parse(str(source_path), **kwargs)
        else:
            if (
                isinstance(source, LocalResource)
                and source.source_type == SourceType.FEISHU
                and source.meta.get("feishu_content_kind") == "file"
                and self._parser_registry.get_parser_for_file(source_path) is None
            ):
                from openviking.parse.parsers.upload_utils import is_text_file

                if not is_text_file(source_path):
                    raise InvalidArgumentError(
                        "Unsupported Drive file format for the selected internal parser: "
                        f"{Path(source_path).suffix.lower() or '(no extension)'}"
                    )
            if (
                isinstance(source, LocalResource)
                and source.source_type == SourceType.FEISHU
                and Path(source_path).is_dir()
                and not kwargs.get("source_name")
                and source.meta.get("original_filename")
            ):
                # Feishu folders and wiki trees are materialized into random
                # temporary directories; name the parsed directory from the
                # Feishu display name rather than ov_feishu_*_<random>.
                kwargs["source_name"] = str(source.meta["original_filename"])
            logger.debug(
                "Parser selected parser=ParserRegistry source=%s",
                safe_uri_for_log(str(source_path)),
            )
            return await self._parser_registry.parse(source_path, **kwargs)

    async def submit(self, source: Union[str, Path, LocalResource], **kwargs) -> str:
        source_path = self._extract_source_path(source)
        api = self._get_understanding_api(kwargs.pop("parser_api_config", None))
        if Path(source_path).is_file():
            source_name = (
                source.meta["resolved_name"]
                if isinstance(source, LocalResource)
                else kwargs.get("source_name")
            )
            return await api.submit_file(
                source_path,
                instruction=kwargs.get("instruction", ""),
                source_name=source_name,
                resolved_extension=(
                    source.meta["resolved_extension"]
                    if isinstance(source, LocalResource)
                    else kwargs.get("resolved_extension", "")
                ),
            )
        if not self.should_use_understanding_api(str(source_path)):
            raise ValueError("source is not routed to UnderstandingAPI")
        return await api.submit_url(str(source_path), **kwargs)

    async def upload_file(
        self,
        source: Union[str, Path, LocalResource],
        parser_api_config: Optional["ParserApiConfig"] = None,
    ) -> str:
        """Upload a local source file and return only the external Files API file_id."""
        source_path = self._extract_source_path(source)
        source_name = source.meta["resolved_name"] if isinstance(source, LocalResource) else None
        return await self._get_understanding_api(parser_api_config).upload_file(
            source_path,
            source_name=source_name,
            resolved_extension=(
                source.meta["resolved_extension"] if isinstance(source, LocalResource) else ""
            ),
        )

    def _extract_source_path(self, source: Union[str, Path, LocalResource]) -> Union[str, Path]:
        """Extract a filesystem path from the source."""
        if hasattr(source, "path"):
            return source.path
        return source

    def _get_understanding_api(self, parser_api_config: Optional["ParserApiConfig"] = None):
        from openviking.parse.understanding_api import UnderstandingAPI

        # An Account-resolved config is call-scoped; the cached client serves
        # unmanaged callers with the Cluster configuration.
        if parser_api_config is not None:
            return UnderstandingAPI(parser_api_config)
        if self._understanding_api is None:
            self._understanding_api = UnderstandingAPI()
        return self._understanding_api
