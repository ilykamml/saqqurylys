"""Google Ads bridge for google-ads-transparency-mcp==0.3.0 (MIT).

Install in the shared HTML Python environment, or select GOOGLE_ADS_PYTHON.
Only package APIs perform source discovery/parsing; this response hook retains
original bytes, rejects redirects/unexpected hosts, and bounds requests.
Source collection uses the package's requests transport without proxy rotation.
Node still owns SafeHTTP image/landing validation and the 45-second process
deadline. Inventory is capped at 100 creatives / 10 queries / 10 advertisers;
Node retains pending native IDs and original queries in a scoped compressed
google-library-1 cursor (maximum 4096 bytes). Resume only fetches ad details,
without repeating discovery. Anything beyond capture caps remains unchecked,
not absent; inventoryLimited reports truncation. This is not a full archive.
No identity or source-use permissions are granted by a library search result.
"""
import base64
import datetime
import json
import sys
from urllib.parse import parse_qs, urlparse

import requests
from google_ads_transparency_mcp import GoogleAdsTransparency

settings = json.load(sys.stdin)
evidence = []
lookups = {}
total = 0
original_send = requests.Session.send


def send(self, request, **kwargs):
    global total
    parsed = urlparse(request.url)
    if parsed.scheme != "https" or parsed.port not in {None, 443} or parsed.username or parsed.password or parsed.hostname not in {"adstransparency.google.com", "displayads-formats.googleusercontent.com", "tpc.googlesyndication.com"}:
        raise RuntimeError("Unexpected Google collector host")
    if len(evidence) >= 64:
        raise RuntimeError("Google collector exceeded 64 requests")
    kwargs["timeout"] = 20
    kwargs["allow_redirects"] = False
    response = original_send(self, request, **kwargs)
    total += len(response.content)
    if total > 32 * 1024 * 1024 or len(response.content) > 8 * 1024 * 1024:
        raise RuntimeError("Google collector response byte limit exceeded")
    if response.status_code != 200:
        raise RuntimeError(f"Google collector HTTP {response.status_code}; redirects/authentication are not followed")
    body = request.body.decode() if isinstance(request.body, bytes) else request.body
    proof = {"url": response.url, "request": body, "body": base64.b64encode(response.content).decode(), "status": response.status_code,
             "contentType": response.headers.get("content-type", "").split(";")[0], "fetchedAt": datetime.datetime.now(datetime.timezone.utc).isoformat()}
    evidence.append(proof)
    if "/LookupService/GetCreativeById" in response.url:
        payload = json.loads(parse_qs(body)["f.req"][0])
        lookups[payload["1"] + ":" + payload["2"]] = proof
    return response


requests.Session.send = send
client = GoogleAdsTransparency(region="KZ", proxy={}, min_interval=1.2)
inventory = settings.get("pending")
limited = settings.get("inventoryLimited", False)
if inventory is None:
    inventory = []
    seen = set()
    candidates = 0
    queries = settings["queries"]
    limited = len(queries) > 10
    for query in queries[:10]:
        advertisers = client.search_advertisers(query)
        if len(advertisers) > 10 - candidates:
            limited = True
        for advertiser in advertisers[:10 - candidates]:
            candidates += 1
            aid = advertiser["advertiser_id"]
            ids = client.get_creative_ids(aid, count=100)
            if len(ids) == 100:
                limited = True
            for cid in ids:
                if (aid, cid) not in seen:
                    if len(inventory) == 100:
                        limited = True
                        break
                    inventory.append({"advertiserId": aid, "id": cid, "query": query})
                    seen.add((aid, cid))
            if len(inventory) == 100:
                limited = True
                break
        if len(inventory) == 100 or candidates >= 10:
            limited = True
            break
rows = []
for item in inventory[:settings["limit"]]:
    aid, cid = item["advertiserId"], item["id"]
    detail = client.get_ad_detail(aid, cid)
    rows.append({**item, "detail": detail, "document": lookups[aid + ":" + cid]})
json.dump({"rows": rows, "pending": inventory[settings["limit"]:], "inventoryLimited": limited, "evidence": evidence}, sys.stdout, ensure_ascii=False)
