from types import SimpleNamespace
from unittest.mock import patch

import pytest
from scrapy import Request, Spider
from scrapy.crawler import Crawler
from scrapy.downloadermiddlewares.httpproxy import HttpProxyMiddleware
from scrapy.downloadermiddlewares.redirect import RedirectMiddleware
from scrapy.exceptions import IgnoreRequest
from scrapy.http import Response
from scrapy.settings import Settings

from openviking.parse.accessors.web_crawler.config import CrawlConfig
from openviking.parse.accessors.web_crawler.middlewares import (
    ParserNetworkProxyMiddleware,
    PinnedPublicTwistedResolver,
    RequestValidatorMiddleware,
)
from openviking.parse.accessors.web_crawler.web_crawler import _build_settings
from openviking.utils.network_guard import ensure_public_remote_target


class TestParserRequestRouting:
    def test_raises_ignore_when_validator_rejects(self):
        def reject(url):
            raise ValueError(f"private address: {url}")

        spider = SimpleNamespace(config=CrawlConfig(request_validator=reject))
        request = Request("http://169.254.169.254/latest/meta-data/")
        with pytest.raises(IgnoreRequest, match="private address"):
            RequestValidatorMiddleware().process_request(request, spider)

    def test_redirects_revalidate_and_select_proxy_or_direct_route(self):
        environment = {
            "HTTP_PROXY": "http://http-proxy.example:8118",
            "HTTPS_PROXY": "http://https-proxy.example:8118",
            "NO_PROXY": "93.184.0.0/16",
        }
        seen = []
        spider = SimpleNamespace(
            config=CrawlConfig(request_validator=seen.append),
            network_env=environment,
        )
        validator = RequestValidatorMiddleware()
        routing = ParserNetworkProxyMiddleware()
        redirects = RedirectMiddleware.from_crawler(Crawler(Spider, Settings()))

        with patch.dict("os.environ", environment, clear=True):
            native_proxy = HttpProxyMiddleware()
            request = Request("http://example.com/start")
            validator.process_request(request, spider)
            routing.process_request(request, spider)
            native_proxy.process_request(request, spider)
            assert request.meta["proxy"] == environment["HTTP_PROXY"]

            response = Response(
                request.url, status=301, headers={"Location": "https://example.com/final"}
            )
            request = redirects.process_response(request, response, spider)
            validator.process_request(request, spider)
            routing.process_request(request, spider)
            native_proxy.process_request(request, spider)
            assert request.meta["proxy"] == environment["HTTPS_PROXY"]

            response = Response(
                request.url, status=302, headers={"Location": "http://93.184.216.34/article"}
            )
            request = redirects.process_response(request, response, spider)
            validator.process_request(request, spider)
            routing.process_request(request, spider)
            native_proxy.process_request(request, spider)
            assert request.meta["proxy"] is None

        assert seen == [
            "http://example.com/start",
            "https://example.com/final",
            "http://93.184.216.34/article",
        ]

        # Without adapter proxies, active request validation blocks env proxy pickup
        # and installs PinnedPublicTwistedResolver to pin DNS on connect.
        direct_spider = SimpleNamespace(
            config=CrawlConfig(request_validator=ensure_public_remote_target), network_env={}
        )
        with patch.dict("os.environ", {"HTTP_PROXY": "http://env-proxy:8080"}, clear=True):
            req = Request("http://example.com/direct")
            routing.process_request(req, direct_spider)
            HttpProxyMiddleware().process_request(req, direct_spider)
            assert req.meta["proxy"] is None

        settings = _build_settings(direct_spider.config, environment)
        resolver_key = "TWISTED_DNS_RESOLVER" if "TWISTED_DNS_RESOLVER" in settings else "DNS_RESOLVER"
        assert settings[resolver_key].endswith(".PinnedPublicTwistedResolver")
        assert settings.getlist("OPENVIKING_ALLOWED_PROXY_HOSTS") == [
            "http-proxy.example",
            "https-proxy.example",
        ]

        delegated: list[str] = []
        orig = SimpleNamespace(resolveHostName=lambda r, h, *_a: delegated.append(h))
        reactor = SimpleNamespace(nameResolver=orig, getThreadPool=lambda: None)
        resolver = PinnedPublicTwistedResolver.from_crawler(
            SimpleNamespace(settings=settings), reactor
        )
        resolver.resolveHostName(SimpleNamespace(), "http-proxy.example", 8118)
        assert delegated == ["http-proxy.example"]

        from twisted.internet import defer

        dns_seq = iter([{"93.184.216.34"}, {"169.254.169.254"}])
        with (
            patch(
                "openviking.parse.accessors.web_crawler.middlewares.threads.deferToThreadPool",
                lambda _r, _p, fn, *args: defer.execute(fn, *args),
            ),
            patch(
                "openviking.utils.network_guard._resolve_host_addresses",
                lambda _h: next(dns_seq),
            ),
        ):
            for expected_ips in (["93.184.216.34"], []):
                got, done = [], []
                rcv = SimpleNamespace(
                    resolutionBegan=lambda _res: None,
                    addressResolved=lambda addr, out=got: out.append(addr.host),
                    resolutionComplete=lambda out=done: out.append(True),
                )
                resolver.resolveHostName(rcv, "rebind.example.com", 80)
                assert done == [True] and got == expected_ips
