"""One bounded MetaAdsCollector page; stdout is the bridge protocol, never logs.

Requires meta-ads-collector==1.6.0 in .eve/html-venv, or an explicit interpreter
selected by META_ADS_PYTHON_EXECUTABLE in the TypeScript adapter. No account,
personal cookies, browser, or ad seed URLs are used. The package owns collection
and creative parsing. Preserve the actual GraphQL response bytes separately from
its model projection; collected_at is not source content. Native cursor, session
and collation identifiers are passed through between bounded page invocations.
"""
import base64
import json
import sys
from importlib.metadata import version

from meta_ads_collector.client import MetaAdsClient
from meta_ads_collector.models import Ad


class CapturingClient(MetaAdsClient):
    def _make_graphql_request(self, *args, **kwargs):
        response = super()._make_graphql_request(*args, **kwargs)
        self.captured = bytes(response.content)
        return response


request = json.load(sys.stdin)
client = CapturingClient(timeout=20, max_retries=1)
try:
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
finally:
    client.close()
