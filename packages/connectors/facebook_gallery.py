"""One bounded anonymous Facebook photo-set batch using unmodified gallery-dl."""
import ipaddress
import json
import os
import re
import socket
import sys
from urllib.parse import urlsplit

HOSTS = {"facebook.com", "www.facebook.com"}


def collect(request):
    source = request["url"]
    profile = re.fullmatch(r"https://www\.facebook\.com/(\d{1,30})/photos", source)
    if not profile:
        raise ValueError("Unsupported Facebook album inventory URL")
    limit = request["limit"]
    if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 10:
        raise ValueError("Invalid Facebook batch size")
    cursor = request.get("cursor")
    if cursor and (set(cursor) != {"setId", "nextId", "firstId"}
                   or not re.fullmatch(r"[a-z]+\.\d+(?:\.\-?\d+)*", cursor["setId"])
                   or any(not re.fullmatch(r"\d{1,30}", cursor[k]) for k in ("nextId", "firstId"))):
        raise ValueError("Invalid Facebook continuation")
    try:
        import requests
        from gallery_dl import config, version
        from gallery_dl.extractor.facebook import FacebookPhotosExtractor, FacebookSetExtractor
        from gallery_dl.extractor.message import Message
        from gallery_dl.job import Job
    except ImportError:
        return {"status": "needs_configuration", "message": "Install gallery-dl==1.32.17 in the HTML Python runtime"}
    if version.__version__ != "1.32.17":
        return {"status": "needs_configuration", "message": "Facebook inventory requires gallery-dl==1.32.17"}
    pins = request["publicAddresses"]
    if set(pins) != HOSTS or any(not ipaddress.ip_address(ip).is_global for ip in pins.values()):
        raise ValueError("Missing public Facebook DNS pins")
    if any(os.environ.get(k) for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy")):
        raise ValueError("Proxy routing cannot preserve Facebook DNS pins")
    native_dns = socket.getaddrinfo
    native_send = requests.Session.send
    budget = {"requests": 0, "bytes": 0}

    def dns(host, port, *args, **kwargs):
        if host not in HOSTS or str(port) != "443":
            raise ValueError("Unadmitted Facebook socket")
        return native_dns(pins[host], port, *args, **kwargs)

    def send(session, prepared, **kwargs):
        u = urlsplit(prepared.url)
        if (u.scheme != "https" or u.hostname not in HOSTS or u.port not in (None, 443)
                or u.username or u.password or kwargs.get("proxies")):
            raise ValueError("Unadmitted Facebook metadata request")
        budget["requests"] += 1
        if budget["requests"] > limit + 3:
            raise ValueError("Facebook request budget exceeded")
        prepared.headers["Accept-Encoding"] = "identity"
        prepared.headers.pop("Cookie", None)
        kwargs.update(stream=True, timeout=10, verify=True, allow_redirects=False)
        response = native_send(session, prepared, **kwargs)
        if response.status_code != 200 or response.headers.get("Content-Encoding", "identity").lower() not in ("", "identity"):
            response.close()
            raise ValueError("Facebook metadata requires an uncompressed HTTP200, no redirect/auth bypass")
        body = response.raw.read(min(8 * 1024 * 1024, 32 * 1024 * 1024 - budget["bytes"]) + 1, decode_content=False)
        response.close()
        budget["bytes"] += len(body)
        if len(body) > 8 * 1024 * 1024 or budget["bytes"] > 32 * 1024 * 1024:
            raise ValueError("Facebook metadata byte budget exceeded")
        response._content, response._content_consumed = body, True
        return response

    socket.getaddrinfo = dns
    setattr(requests.Session, "send", send)
    try:
        for key, value in {"retries": 0, "fallback-retries": 0, "sleep-request": 0, "author-followups": False, "videos": False}.items():
            config.set(("extractor", "facebook"), key, value)
        entry = (f"https://www.facebook.com/photo/?fbid={cursor['nextId']}&set={cursor['setId']}&setextract"
                 if cursor else source)
        cls = FacebookSetExtractor if cursor else FacebookPhotosExtractor
        extractor = cls.from_url(entry)
        Job(extractor)
        extractor.initialize()
        photos, seen, next_cursor = [], set(), None
        first = cursor["firstId"] if cursor else None
        for item in extractor.items():
            if item[0] != Message.Url:
                continue
            photo = item[2].copy()
            if not re.fullmatch(r"\d{1,30}", str(photo.get("id", ""))) or str(photo.get("user_id")) != profile[1]:
                raise ValueError("Facebook photo does not belong to requested native profile")
            if cursor and (str(photo.get("set_id")) != cursor["setId"] or not photos and photo["id"] != cursor["nextId"]):
                raise ValueError("Facebook native continuation does not match requested set/photo")
            if photo["id"] in seen:
                break
            first = first or photo["id"]
            seen.add(photo["id"])
            photo["date"] = str(photo["date"]) if photo.get("date") is not None else None
            photos.append(photo)
            nxt = photo.get("next_photo_id")
            if not nxt or nxt == first or nxt in seen:
                break
            if len(photos) >= limit:
                next_cursor = {"setId": photo["set_id"], "nextId": nxt, "firstId": first}
                break
        if not photos:
            return {"status": "error", "message": "No native photo-set records obtained; empty/full feed not asserted"}
        return {"status": "available", "inventory": {"schema": "facebook-album-1", "tool": "gallery-dl",
                "toolVersion": version.__version__, "sourceUrl": source, "profileId": profile[1], "photos": photos,
                "nextCursor": next_cursor, "complete": False, "scope": "album photos only; wall posts, reels and outbound links not acquired",
                "requests": budget["requests"]}}
    finally:
        socket.getaddrinfo = native_dns
        setattr(requests.Session, "send", native_send)


if __name__ == "__main__":
    try:
        result = collect(json.load(sys.stdin))
    except Exception:
        result = {"status": "error", "message": "Facebook album transport failed; no auth bypass, empty feed or full history substituted"}
    json.dump(result, sys.stdout, ensure_ascii=False)
