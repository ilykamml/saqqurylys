"""Authored HTML responses through the installed, unmodified Facebook extractor; no sockets."""
import importlib.util
import io
import json
import os
from pathlib import Path
from unittest.mock import patch
import requests


def exercise():
    spec = importlib.util.spec_from_file_location("facebook_gallery", Path(__file__).with_name("facebook_gallery.py"))
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    calls = []
    album = "pb.123456789.-2207520000"
    profile = "https://www.facebook.com/123456789/photos"

    def send(session, prepared, **kwargs):
        url = prepared.url
        calls.append(url)
        assert kwargs["allow_redirects"] is False
        assert "Cookie" not in prepared.headers
        if url == "https://www.facebook.com/123456789/photos_by":
            body = '"pageItems":"set=' + album + '","page_info"'
        elif url == "https://www.facebook.com/media/set/?set=" + album:
            body = ('"mediaSetToken":"' + album + '","owner":{"__typename":"User","id":"123456789"},'
                    '"title":{"text":"Album"},{"__typename":"Photo","id":"101"')
        else:
            from urllib.parse import urlsplit, parse_qs
            query = parse_qs(urlsplit(url).query)
            assert url.startswith("https://www.facebook.com/photo/?fbid=") and query["set"] == [album]
            pid = query["fbid"][0]
            assert pid in ("101", "102", "103", "104", "105", "106")
            nxt = str(int(pid) + 1) if pid != "106" else ""
            body = ('"__isNode":"Photo","id":"' + pid + '","owner":{"__typename":"User","id":"123456789"},'
                    '"message":{"delight_ranges":[],"text":""},"message_preferred_body",'
                    '"created_time":1690000000,"image":{"uri":"https://scontent.test.fbcdn.net/photo' + pid + '.png","x":0},'
                    '"url":"https:\\/\\/www.facebook.com\\/photo\\/?fbid=' + pid + '&set=' + album + '",'
                    '"nextMediaAfterNodeId":{"__typename":"Photo","id":"' + nxt + '"}')
        response = requests.Response()
        response.status_code = 200
        response.url = url
        response.raw = io.BytesIO(body.encode())
        return response

    # BytesIO has no urllib3 decode_content keyword; retain the same bounded read interface.
    class Raw(io.BytesIO):
        def read(self, size: int | None = -1, decode_content=False):
            return super().read(size)

    def fake_send(session, prepared, **kwargs):
        response = send(session, prepared, **kwargs)
        response.raw = Raw(response.raw.getvalue())
        return response

    with patch.object(requests.Session, "send", fake_send), patch.dict(os.environ, {key: "" for key in (
            "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy")}):
        request = {"url": profile, "limit": 2, "publicAddresses": {"facebook.com": "93.184.216.34", "www.facebook.com": "93.184.216.34"}}
        first = module.collect(request)
        assert first["status"] == "available", first
        assert [p["id"] for p in first["inventory"]["photos"]] == ["101", "102"]
        second = module.collect({**request, "cursor": first["inventory"]["nextCursor"]})
        assert [p["id"] for p in second["inventory"]["photos"]] == ["103", "104"]
        assert second["inventory"]["nextCursor"]["nextId"] == "105"
        assert len(calls) == 7, calls
        assert calls.count("https://www.facebook.com/photo/?fbid=101&set=" + album) == 1
        assert len(first["inventory"]["photos"]) == 2
    return {"batches": [first, second], "requests": calls, "externalHTTP": 0}


if __name__ == "__main__":
    print(json.dumps(exercise(), ensure_ascii=False))
