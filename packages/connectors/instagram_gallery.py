"""Bounded Instagram gallery-dl metadata with an explicit private session and opt-in renewal."""
import datetime
import http.cookiejar
import ipaddress
import json
import os
import re
import socket
import stat
import sys
from urllib.parse import urlsplit

HOSTS = {"instagram.com", "www.instagram.com", "i.instagram.com"}
STATIC_HOST = "static.cdninstagram.com"
NETWORK_HOSTS = HOSTS | {STATIC_HOST}


class PageBoundary(Exception):
    pass


def persist_cookies(extractor, path):
    if any(c.domain.lstrip(".").lower() not in HOSTS for c in extractor.cookies):
        raise ValueError("Non-Instagram cookie persistence refused")
    if os.path.lexists(path + ".tmp"):
        raise ValueError("Cookie temporary path already exists")
    previous = os.lstat(path)
    if not stat.S_ISREG(previous.st_mode) or previous.st_uid != os.getuid() or previous.st_mode & 0o077:
        raise ValueError("Cookie persistence requires a private owned regular file")
    extractor.cookies_file = path
    old_umask = os.umask(0o077)
    try:
        extractor.cookies_store()
    finally:
        os.umask(old_umask)
    saved = os.stat(path)
    if (saved.st_dev, saved.st_ino) == (previous.st_dev, previous.st_ino) or saved.st_mode & 0o077:
        raise ValueError("Native cookie persistence did not complete privately")


PROFILE_CONTENT_QUERY = "PolarisProfilePageContentQuery"
PROFILE_TREATMENT_VARIABLE = "__relay_internal__pv__PolarisProfileInformTreatmentBannerEnabledrelayprovider"


def install_profile_query_compatibility(extractor):
    """Supply the one variable omitted by gallery-dl 1.32.17's profile operation."""
    api = extractor.api
    native_call_graphql = api._call_graphql

    def call_graphql(opname, variables, **kwargs):
        if opname == PROFILE_CONTENT_QUERY:
            variables = dict(variables)
            variables.setdefault(PROFILE_TREATMENT_VARIABLE, False)
        return native_call_graphql(opname, variables, **kwargs)

    api._call_graphql = call_graphql


def main():
    request = json.load(sys.stdin)
    source = request["url"]
    parsed = urlsplit(source)
    if (parsed.scheme != "https" or parsed.netloc not in HOSTS or parsed.query or parsed.fragment
            or not re.fullmatch(r"/(?:[A-Za-z0-9_.]+(?:/posts)?|(?:[A-Za-z0-9_.]{1,30}/)?(?:p|reel)/[A-Za-z0-9_-]{5,64}|stories/[A-Za-z0-9_.]+)/?", parsed.path)):
        raise ValueError("Unsupported Instagram inventory URL")
    cookie_path = request.get("cookieFile")
    if not cookie_path:
        return {"status": "needs_configuration", "message": "Configure INSTAGRAM_COOKIES_FILE with an explicit Instagram-only Netscape cookie file; no password or browser-profile access is used"}
    try:
        import requests
        from gallery_dl import config, version
        from gallery_dl.exception import ControlException
        from gallery_dl.job import Job
        from gallery_dl.extractor.instagram import InstagramPostExtractor, InstagramPostsExtractor, InstagramStoriesExtractor
        from gallery_dl.extractor.message import Message
    except ImportError:
        return {"status": "needs_configuration", "message": "Install gallery-dl==1.32.17 in INSTAGRAM_PYTHON_EXECUTABLE runtime"}

    class SessionInvalid(ControlException):
        """Pass through native lookup handlers so only login_required can renew."""

    try:
        if not os.path.isabs(cookie_path):
            raise ValueError()
        from gallery_dl.util import cookiestxt_load
        cookies = http.cookiejar.CookieJar()
        fd = os.open(cookie_path, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                    or info.st_mode & 0o077 or info.st_size > 1024 * 1024):
                raise ValueError()
            with os.fdopen(fd, encoding="utf-8", closefd=False) as fp:
                for cookie in cookiestxt_load(fp):
                    cookies.set_cookie(cookie)
        finally:
            os.close(fd)
        if not cookies or any(c.domain.lstrip(".").lower() not in HOSTS for c in cookies):
            raise ValueError()
        if not any(c.name == "sessionid" and c.value and (not c.is_expired() or request.get("credentialFile")) for c in cookies):
            raise ValueError()
    except (OSError, ValueError, http.cookiejar.LoadError):
        return {"status": "needs_configuration", "message": "Instagram cookie file must be absolute, private, owned, regular, <=1MiB, Instagram-only and contain sessionid; expired cookies require explicit credential-file configuration and a native login_required verdict before reauthentication"}
    pins = request.get("publicAddresses", {})
    if set(pins) != NETWORK_HOSTS or any(not ipaddress.ip_address(a).is_global for a in pins.values()):
        raise ValueError("Instagram public DNS pins missing")
    if any(os.environ.get(k) for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy")):
        raise ValueError("Proxy routing cannot preserve Instagram pins")
    native_dns = socket.getaddrinfo

    def pinned_dns(host, port, *args, **kwargs):
        if host not in NETWORK_HOSTS or str(port) != "443":
            raise ValueError("Unadmitted Instagram socket")
        return native_dns(pins[host], port, *args, **kwargs)

    socket.getaddrinfo = pinned_dns
    native_send = requests.Session.send
    budget = {"requests": 0, "bytes": 0}

    def bounded_send(session, prepared, **kwargs):
        u = urlsplit(prepared.url)
        if (u.scheme != "https" or u.hostname not in NETWORK_HOSTS or u.port not in (None, 443)
                or u.username or u.password or kwargs.get("proxies")
                or (u.hostname == STATIC_HOST and (not u.path.startswith("/rsrc.php/") or not u.path.endswith(".js")))):
            raise ValueError("Unadmitted Instagram metadata request")
        if u.hostname == STATIC_HOST:
            prepared.headers.pop("Cookie", None)
        budget["requests"] += 1
        if budget["requests"] > 12:
            raise ValueError("Instagram metadata request limit")
        prepared.headers["Accept-Encoding"] = "identity"
        kwargs.update(stream=True, timeout=10, verify=True, allow_redirects=False)
        response = native_send(session, prepared, **kwargs)
        if 300 <= response.status_code < 400:
            response.close()
            raise ValueError("Instagram metadata redirect not followed")
        if response.headers.get("Content-Encoding", "identity").lower() not in ("", "identity"):
            response.close()
            raise ValueError("Compressed Instagram metadata response not admitted")
        body = response.raw.read(min(8 * 1024 * 1024, 16 * 1024 * 1024 - budget["bytes"]) + 1, decode_content=False)
        response.close()
        budget["bytes"] += len(body)
        if len(body) > 8 * 1024 * 1024 or budget["bytes"] > 16 * 1024 * 1024:
            raise ValueError("Instagram metadata byte limit")
        try:
            payload = json.loads(body)
        except (ValueError, UnicodeDecodeError):
            payload = None
        if response.status_code != 429 and isinstance(payload, dict) and (payload.get("message") == "login_required" or payload.get("error_type") == "login_required"):
            raise SessionInvalid()
        if response.status_code in (401, 403, 429):
            raise ValueError("Instagram HTTP " + str(response.status_code))
        response._content = body
        response._content_consumed = True
        return response

    setattr(requests.Session, "send", bounded_send)
    config.set(("extractor", "instagram"), "retries", 0)
    config.set(("extractor", "instagram"), "sleep-request", 0)
    config.set(("extractor", "instagram"), "videos", "merged")
    config.set(("extractor", "instagram"), "cursor", request.get("cursor") or True)
    config.set(("extractor", "instagram"), "split", True)
    if parsed.path.startswith("/stories/"):
        cls = InstagramStoriesExtractor
    elif re.match(r"/(?:[A-Za-z0-9_.]{1,30}/)?(?:p|reel)/", parsed.path):
        cls = InstagramPostExtractor
    else:
        cls = InstagramPostsExtractor
        source = source.rstrip("/")
        if not source.endswith("/posts"):
            source += "/posts"
        source += "/"
    extractor = cls.from_url(source)
    Job(extractor)  # Native setup supplies the library's required logger adapter.
    extractor.initialize()
    install_profile_query_compatibility(extractor)
    extractor.cookies.update(cookies)
    extractor.csrf_token = extractor.cookies.get("csrftoken", domain=".instagram.com") or extractor.csrf_token
    next_cursor = None

    def page_boundary(cursor):
        nonlocal next_cursor
        if cursor:
            next_cursor = str(cursor)
            raise PageBoundary()
        return cursor

    # Stop only at gallery-dl's native completed-page boundary, never at an arbitrary item offset.
    extractor._update_cursor = page_boundary
    posts = []
    current = None
    complete = False

    def metadata_items():
        nonlocal extractor, current, next_cursor
        try:
            yield from extractor.items()
        except SessionInvalid:
            if not request.get("credentialFile"):
                raise
            # Ready-library login only after an exact native login_required verdict.
            # A 429, generic 403, network failure or challenge never reaches this branch.
            import importlib.util
            path = os.path.join(os.path.dirname(__file__), "instagram_login.py")
            spec = importlib.util.spec_from_file_location("saq_instagram_login", path)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            renewed, lock = module.reauthenticate(request["credentialFile"], cookie_path)
            try:
                posts.clear()
                current = None
                next_cursor = None
                extractor = cls.from_url(source)
                Job(extractor)
                extractor.initialize()
                install_profile_query_compatibility(extractor)
                extractor.cookies.clear()
                extractor.cookies.update(renewed)
                extractor.csrf_token = extractor.cookies.get("csrftoken", domain=".instagram.com") or extractor.csrf_token
                extractor._update_cursor = page_boundary
                persist_cookies(extractor, cookie_path)
                request["updateCookies"] = True
                yield from extractor.items()
            finally:
                os.close(lock)
    try:
        for message, value, data in metadata_items():
            if message == Message.Directory:
                if len(posts) >= 100:
                    raise ValueError("Instagram metadata item limit; continuation unavailable")
                date = data.get("date")
                current = {"id": str(data.get("post_id") or data.get("id") or ""),
                           "sourceUrl": data.get("post_url"), "caption": data.get("description") or "",
                           "uploader": data.get("username"), "date": date.isoformat() + "Z" if isinstance(date, datetime.datetime) and date.tzinfo is None else date.isoformat() if isinstance(date, datetime.datetime) else None,
                           "expectedMediaCount": data.get("count"), "media": []}
                posts.append(current)
            elif message == Message.Url:
                if current is None or len(current["media"]) >= 100:
                    raise ValueError("Instagram metadata media limit")
                media_url = urlsplit(value)
                if media_url.scheme != "https" or media_url.username or media_url.password:
                    raise ValueError("Non-HTTPS native media URL")
                if parsed.path.startswith("/stories/"):
                    current["id"] = str(data["media_id"])
                    current["sourceUrl"] = data["post_url"].rstrip("/") + "/" + current["id"] + "/"
                    date = data.get("date")
                    current["date"] = date.isoformat() + "Z" if isinstance(date, datetime.datetime) and date.tzinfo is None else date.isoformat() if isinstance(date, datetime.datetime) else None
                current["media"].append({"url": value, "order": data.get("num"), "id": str(data.get("media_id") or ""),
                                          "kind": "video" if data.get("video_url") else "image",
                                          "previewUrl": data.get("display_url"), "width": data.get("width"), "height": data.get("height")})
        # gallery-dl may terminate on unknown/changed API shape; do not assert full-feed completeness.
    except PageBoundary:
        pass
    if extractor.status:
        raise ValueError("gallery-dl extractor reported failure")
    if request.get("updateCookies"):
        persist_cookies(extractor, cookie_path)
    return {"status": "available", "inventory": {"schema": "instagram-inventory-1", "tool": "gallery-dl", "toolVersion": version.__version__,
            "sourceUrl": request["url"], "posts": posts, "nextCursor": next_cursor, "complete": complete,
            "scope": "one native page or available story set; completeness unverified", "requests": budget["requests"]}}


if __name__ == "__main__":
    try:
        result = main()
    except Exception as exc:
        # Never emit cookies, signed URLs, publisher response bodies or account identifiers in errors.
        message = str(exc)
        safe = message if message.startswith("Instagram HTTP ") or type(exc).__name__ == "OwnerAuthenticationRequired" else type(exc).__name__
        auth = message in ("Instagram HTTP 401", "Instagram HTTP 403") or type(exc).__name__ in ("AuthenticationError", "AuthorizationError", "SessionInvalid", "OwnerAuthenticationRequired")
        result = {"status": "needs_configuration" if auth else "error",
                  "message": ("Instagram session requires owner authentication or configuration; bounded login did not complete: " if auth
                              else "gallery-dl Instagram metadata acquisition failed: ") + safe}
    print(json.dumps(result, ensure_ascii=False))
