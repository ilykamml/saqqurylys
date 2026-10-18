"""Anonymous, metadata-only extraction of one explicit Instagram post using yt-dlp."""
import json
import re
import sys
import ipaddress
import os
import socket
from urllib.parse import urlsplit


def protected_downloader(yt_dlp, public_addresses):
    """Use yt-dlp's native urllib handler only, with admitted DNS pins and bounded bodies."""
    from yt_dlp.networking import _urllib

    hosts = {"instagram.com", "www.instagram.com", "i.instagram.com"}
    if any(os.environ.get(key) for key in (
        "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy",
    )):
        raise ValueError("Configured proxy routing cannot preserve Instagram DNS pinning")
    if set(public_addresses) != hosts:
        raise ValueError("Missing fixed Instagram host pins")
    for address in public_addresses.values():
        if not ipaddress.ip_address(address).is_global:
            raise ValueError("Instagram pin is not a public address")

    native_getaddrinfo = socket.getaddrinfo

    def pinned_getaddrinfo(host, port, *args, **kwargs):
        if host not in hosts or str(port) != "443":
            raise ValueError("Unadmitted Instagram socket destination")
        # Keep URL hostname untouched for TLS SNI/certificate validation. Only DNS is pinned.
        return native_getaddrinfo(public_addresses[host], port, *args, **kwargs)

    socket.getaddrinfo = pinned_getaddrinfo
    budget = {"bytes": 0, "requests": 0}

    class PinnedHTTPHandler(_urllib.HTTPHandler):
        def http_request(self, req):
            parsed = urlsplit(req.full_url)
            if (parsed.scheme != "https" or parsed.hostname not in hosts
                    or parsed.port not in (None, 443) or parsed.username or parsed.password):
                raise ValueError("Unadmitted Instagram request/redirect destination")
            budget["requests"] += 1
            if budget["requests"] > 12:
                raise ValueError("Instagram metadata request limit exceeded")
            req.add_header("Accept-Encoding", "identity")
            return super().http_request(req)

        https_request = http_request

        def http_response(self, req, response):
            # Refuse decompression rather than accepting an unbounded compressed body.
            if response.headers.get("Content-Encoding", "identity").lower() not in ("", "identity"):
                response.close()
                raise ValueError("Compressed Instagram metadata response is not admitted")
            if int(response.headers.get("Content-Length", "0")) > 8 * 1024 * 1024:
                response.close()
                raise ValueError("Instagram metadata body exceeds 8 MiB")
            native_read = response.read
            consumed = 0

            def bounded_read(size=-1):
                nonlocal consumed
                available = min(8 * 1024 * 1024 - consumed, 16 * 1024 * 1024 - budget["bytes"])
                data = native_read(min(size, available + 1) if size is not None and size >= 0 else available + 1)
                consumed += len(data)
                budget["bytes"] += len(data)
                if consumed > 8 * 1024 * 1024 or budget["bytes"] > 16 * 1024 * 1024:
                    response.close()
                    raise ValueError("Instagram metadata response byte budget exceeded")
                return data

            response.read = bounded_read
            return response

        https_response = http_response

    # Process-local, pinned-library extension points; neither curl nor requests can bypass DNS admission.
    class PinnedUrllibRH(_urllib.UrllibRH):
        _SUPPORTED_URL_SCHEMES = ("https",)
        _SUPPORTED_PROXY_SCHEMES = ()

    _urllib.HTTPHandler = PinnedHTTPHandler

    class ProtectedYoutubeDL(yt_dlp.YoutubeDL):
        def build_request_director(self, handlers, preferences=None):
            return super().build_request_director([PinnedUrllibRH], [])

    return ProtectedYoutubeDL


def main():
    request = json.load(sys.stdin)
    url = request.get("url", "")
    parsed = urlsplit(url)
    if (parsed.scheme != "https" or parsed.netloc not in ("instagram.com", "www.instagram.com")
            or not re.fullmatch(r"/(?:reel|p)/[A-Za-z0-9_-]{5,64}/?", parsed.path)):
        raise ValueError("Only an explicit public Instagram reel/post URL is supported")
    try:
        import yt_dlp
        from yt_dlp.version import __version__
    except ImportError:
        print(json.dumps({"status": "needs_configuration", "message": "Install connector requirements (yt-dlp)"}))
        return
    try:
        downloader_class = protected_downloader(yt_dlp, request.get("publicAddresses", {}))
        # No cookies, account, profile iteration, media download, cache or ffmpeg.
        with downloader_class({"quiet": True, "no_warnings": True, "skip_download": True,
                               "noplaylist": True, "cachedir": False, "socket_timeout": 20,
                               "retries": 0, "extractor_retries": 0,
                               "allowed_extractors": ["Instagram$"]}) as downloader:
            info = downloader.extract_info(url, download=False)
        if not info or info.get("_type") in ("playlist", "multi_video"):
            raise ValueError("A single post with a cover is required; playlists are not collected")
        thumbnails = [item for item in (info.get("thumbnails") or []) if item.get("url")]
        cover = max(thumbnails, key=lambda item: (item.get("width") or 0) * (item.get("height") or 0), default={})
        # A truthful projection of tool output, not publisher HTML or an HTTP response body.
        snapshot = {"schema": "instagram-post-1", "tool": "yt-dlp", "toolVersion": __version__,
                    "sourceUrl": url, "id": info.get("id"), "title": info.get("title") or "",
                    "caption": info.get("description") or "", "channel": info.get("channel"),
                    "uploader": info.get("uploader"), "uploaderId": info.get("uploader_id"),
                    "timestamp": info.get("timestamp"),
                    "cover": {"url": cover.get("url") or info.get("thumbnail"),
                              "width": cover.get("width") or info.get("width"),
                              "height": cover.get("height") or info.get("height")}}
        print(json.dumps({"status": "available", "snapshot": snapshot}, ensure_ascii=False))
    except Exception:
        # Do not expose signed resource URLs, response dumps or auth advice as source prose.
        print(json.dumps({"status": "error", "message": "Anonymous single-post extraction failed; no login or profile fallback attempted"}))


if __name__ == "__main__":
    main()
