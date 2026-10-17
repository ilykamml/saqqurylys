"""One bounded MetaAdsCollector page; stdout is the bridge protocol, never logs.

Requires meta-ads-collector==1.6.0 in .eve/html-venv, or an explicit interpreter
selected by META_ADS_PYTHON_EXECUTABLE in the TypeScript adapter. No account,
personal cookies, browser, or ad seed URLs are used. The package owns collection
and creative parsing. Preserve the actual GraphQL response bytes separately from
its model projection; collected_at is not source content. Native cursor, session
and collation identifiers are passed through between bounded page invocations.
"""
import base64
import ipaddress
import json
import os
import sys
from importlib.metadata import version
from urllib.parse import urlsplit

from curl_cffi.const import CurlOpt
from curl_cffi.requests import Session
import meta_ads_collector.client as sdk_client

from meta_ads_collector.client import MetaAdsClient
from meta_ads_collector.models import Ad

upstream_failure = None


class PinnedSession(Session):
    """Keep the SDK transport, pinned to the host admitted by Node SafeHTTP."""

    def __init__(self, *args, **kwargs):
        if any(os.environ.get(key) for key in (
            "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy",
        )):
            raise RuntimeError("Configured proxy routing cannot preserve Meta upstream DNS pinning")
        address = ipaddress.ip_address(request["publicAddress"])
        if not address.is_global:
            raise RuntimeError("Meta upstream address is not public")
        pinned = f"[{address}]" if address.version == 6 else str(address)
        kwargs["trust_env"] = False
        kwargs["curl_options"] = {CurlOpt.RESOLVE: [f"www.facebook.com:443:{pinned}"], CurlOpt.PROXY: ""}
        super().__init__(*args, **kwargs)

    def request(self, method, url, **kwargs):
        global upstream_failure
        parsed = urlsplit(url)
        if (parsed.scheme != "https" or parsed.hostname != "www.facebook.com"
                or parsed.port not in {None, 443} or parsed.username or parsed.password):
            raise RuntimeError("Unexpected Meta collector host")
        if self.proxies or kwargs.get("proxy") or kwargs.get("proxies"):
            raise RuntimeError("Configured proxy routing cannot preserve Meta upstream DNS pinning")
        kwargs["allow_redirects"] = False
        kwargs["max_redirects"] = 0
        response = super().request(method, url, **kwargs)
        if response.status_code != 200:
            upstream_failure = {"httpStatus": response.status_code,
                                "message": f"Meta collector HTTP {response.status_code}; redirects/authentication are not followed"}
            raise RuntimeError(upstream_failure["message"])
        return response


# The SDK recreates this session on refresh, so every session retains the pin.
sdk_client.CffiSession = PinnedSession


class CapturingClient(MetaAdsClient):
    def _make_graphql_request(self, *args, **kwargs):
        response = super()._make_graphql_request(*args, **kwargs)
        self.captured = bytes(response.content)
        return response


request = json.load(sys.stdin)
client = None
try:
    client = CapturingClient(timeout=20, max_retries=1)
    result, cursor = client.search_ads(
        query=request["query"], country="KZ", first=request["limit"],
        page_ids=request.get("pageIds"), cursor=request.get("after"),
        session_id=request["sessionId"], collation_token=request["collationToken"],
        search_type="PAGE" if request.get("pageIds") else "KEYWORD_UNORDERED",
    )
    if result.get("error") or result.get("rate_limited") or result.get("session_expired"):
        raise RuntimeError(result.get("error") or "Meta did not return a readable page")
    if "raw" not in result or not getattr(client, "captured", None):
        raise RuntimeError("Meta package did not capture the source response")
    data = result["raw"].get("data") or {}
    library = data.get("ad_library_main") or data.get("adLibraryMain") or {}
    connection = library.get("search_results_connection") or library.get("searchResultsConnection") or data
    if not isinstance(connection.get("edges"), list):
        raise RuntimeError("Meta returned no recognized native search connection")
    page_info = result.get("page_info") or {}
    if (page_info.get("has_next_page") or page_info.get("hasNextPage")) and not cursor:
        raise RuntimeError("Meta reported continuation without a native cursor")
    ads = []
    for row in result["ads"]:
        ad = Ad.from_graphql_response(row).to_dict()
        ad.pop("collected_at", None)
        ads.append(ad)
    json.dump({"version": version("meta-ads-collector"), "raw": base64.b64encode(client.captured).decode(),
               "ads": ads, "after": cursor}, sys.stdout, ensure_ascii=False)
except Exception as error:
    json.dump({"error": upstream_failure or {"message": str(error)[:4096]}}, sys.stdout, ensure_ascii=False)
finally:
    if client is not None:
        client.close()
