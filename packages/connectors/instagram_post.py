"""Anonymous extraction and optional local audio transcription for one Instagram post."""
import json
import re
import sys
import ipaddress
import os
import socket
from urllib.parse import urlsplit
from contextlib import redirect_stdout


def protected_downloader(yt_dlp, public_addresses, allow_audio=False):
    """Use yt-dlp's native urllib handler with pinned public DNS and bounded responses."""
    from yt_dlp.networking import _urllib

    instagram_hosts = {"instagram.com", "www.instagram.com", "i.instagram.com"}
    media_pattern = re.compile(r"^instagram\.[a-z0-9-]+\.fna\.fbcdn\.net$", re.I)
    if any(os.environ.get(key) for key in (
        "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy",
    )):
        raise ValueError("Configured proxy routing cannot preserve Instagram DNS pinning")
    if set(public_addresses) != instagram_hosts:
        raise ValueError("Missing fixed Instagram host pins")
    for address in public_addresses.values():
        if not ipaddress.ip_address(address).is_global:
            raise ValueError("Instagram pin is not a public address")
    native_getaddrinfo = getattr(socket.getaddrinfo, "_instagram_native", socket.getaddrinfo)
    media_pins = {}

    def admitted_media(host):
        return allow_audio and isinstance(host, str) and media_pattern.fullmatch(host) is not None

    def pinned_getaddrinfo(host, port, *args, **kwargs):
        host = str(host).lower()
        if str(port) != "443":
            raise ValueError("Unadmitted Instagram socket port")
        if host in instagram_hosts:
            address = public_addresses[host]
        elif admitted_media(host):
            if host not in media_pins:
                answers = native_getaddrinfo(host, port, *args, **kwargs)
                pins = list(dict.fromkeys(item[4][0] for item in answers))
                if not pins or any(not ipaddress.ip_address(item).is_global for item in pins):
                    raise ValueError("Instagram audio CDN DNS is not entirely public")
                media_pins[host] = pins[0]
            address = media_pins[host]
        else:
            raise ValueError("Unadmitted Instagram socket destination")
        return native_getaddrinfo(address, port, *args, **kwargs)

    pinned_getaddrinfo._instagram_native = native_getaddrinfo
    socket.getaddrinfo = pinned_getaddrinfo
    budget = {"metadata_bytes": 0, "media_bytes": 0, "requests": 0}

    native_http_handler = getattr(_urllib.HTTPHandler, "_instagram_native", _urllib.HTTPHandler)

    class PinnedHTTPHandler(native_http_handler):
        def http_request(self, req):
            parsed = urlsplit(req.full_url)
            host = (parsed.hostname or "").lower()
            if (parsed.scheme != "https" or (host not in instagram_hosts and not admitted_media(host))
                    or parsed.port not in (None, 443) or parsed.username or parsed.password):
                raise ValueError("Unadmitted Instagram request/redirect destination")
            budget["requests"] += 1
            if budget["requests"] > (24 if admitted_media(host) else 12):
                raise ValueError("Instagram request limit exceeded")
            req.add_header("Accept-Encoding", "identity")
            return super().http_request(req)

        https_request = http_request

        def http_response(self, req, response):
            media_response = admitted_media(urlsplit(req.full_url).hostname or "")
            limit = 64 * 1024 * 1024 if media_response else 8 * 1024 * 1024
            budget_key = "media_bytes" if media_response else "metadata_bytes"
            total_limit = 64 * 1024 * 1024 if media_response else 16 * 1024 * 1024
            if response.headers.get("Content-Encoding", "identity").lower() not in ("", "identity"):
                response.close()
                raise ValueError("Compressed Instagram response is not admitted")
            if int(response.headers.get("Content-Length", "0")) > limit:
                response.close()
                raise ValueError("Instagram response exceeds byte limit")
            native_read = response.read
            consumed = 0

            def bounded_read(size=-1):
                nonlocal consumed
                available = min(limit - consumed, total_limit - budget[budget_key])
                data = native_read(min(size, available + 1) if size is not None and size >= 0 else available + 1)
                consumed += len(data)
                budget[budget_key] += len(data)
                if consumed > limit or budget[budget_key] > total_limit:
                    response.close()
                    raise ValueError("Instagram response byte budget exceeded")
                return data

            response.read = bounded_read
            return response

        https_response = http_response

        _instagram_native = native_http_handler

    class PinnedUrllibRH(_urllib.UrllibRH):
        _SUPPORTED_URL_SCHEMES = ("https",)
        _SUPPORTED_PROXY_SCHEMES = ()

    _urllib.HTTPHandler = PinnedHTTPHandler

    class ProtectedYoutubeDL(yt_dlp.YoutubeDL):
        def build_request_director(self, handlers, preferences=None):
            return super().build_request_director([PinnedUrllibRH], [])

    return ProtectedYoutubeDL



def ready_subtitle(ydl_class, info, url, cookie_file=None):
    import glob
    import html
    import tempfile

    tracks = info.get("subtitles") or {}
    languages = sorted((key for key in tracks if key.split("-")[0].lower() in ("ru", "kk")),
                       key=lambda key: 0 if key.split("-")[0].lower() == "ru" else 1)
    if not languages:
        return None
    try:
        with tempfile.TemporaryDirectory(prefix="saq-instagram-subtitle-") as directory:
            os.chmod(directory, 0o700)
            options = {"quiet": True, "no_warnings": True, "noprogress": True, "skip_download": True,
                       "writesubtitles": True, "writeautomaticsub": False,
                       "subtitleslangs": [languages[0]], "subtitlesformat": "vtt/best",
                       "outtmpl": os.path.join(directory, "post.%(ext)s"),
                       "noplaylist": True, "cachedir": False, "socket_timeout": 20,
                       "retries": 0, "allowed_extractors": ["Instagram$"]}
            if cookie_file:
                options["cookiefile"] = cookie_file
            with ydl_class(options) as downloader:
                downloader.download([url])
            files = glob.glob(os.path.join(directory, "*.vtt"))
            if not files:
                return None
            with open(files[0], encoding="utf-8") as subtitle_file:
                raw = subtitle_file.read()
            rows = []
            times = re.compile(r"((?:\d{2}:)?\d{2}:\d{2}\.\d{3})\s+-->\s+((?:\d{2}:)?\d{2}:\d{2}\.\d{3})")
            to_seconds = lambda value: sum(float(part) * multiplier for part, multiplier in
                                           zip(value.split(":"), (3600, 60, 1)[-len(value.split(":")):]))
            current = None
            for line in raw.splitlines():
                match = times.search(line)
                if match:
                    current = [match.group(1), match.group(2), []]
                elif current is not None and line.strip() and not line.startswith(("WEBVTT", "Kind:", "Language:")):
                    current[2].append(html.unescape(re.sub(r"<[^>]*>", "", line.strip())))
                elif current is not None and not line.strip() and current[2]:
                    rows.append({"start": to_seconds(current[0]), "end": to_seconds(current[1]),
                                 "text": " ".join(current[2])})
                    current = None
            if current and current[2]:
                rows.append({"start": to_seconds(current[0]), "end": to_seconds(current[1]),
                             "text": " ".join(current[2])})
            return {"status": "ready", "sourceUrl": url, "provenance": "ready_subtitle:yt-dlp",
                    "model": None, "language": languages[0], "segments": rows[:500]} if rows else None
    except Exception:
        return None


def transcribe_audio(ydl_class, info, url, model_path, cookie_file=None):
    """Prefer a ready Russian/Kazakh subtitle; otherwise transcribe audio-only bytes locally."""
    subtitle = ready_subtitle(ydl_class, info, url, cookie_file)
    if subtitle:
        return subtitle


    formats = [item for item in info.get("formats", [])
               if item.get("url") and item.get("vcodec") == "none" and item.get("acodec") not in (None, "none")]
    if not formats:
        return {"status": "unavailable_audio_only_stream"}
    if not model_path:
        return {"status": "needs_configuration"}
    try:
        from faster_whisper import WhisperModel
    except ImportError:
        return {"status": "needs_configuration"}
    if not os.path.isdir(model_path) or os.path.basename(os.path.normpath(model_path)).lower().endswith(".en"):
        return {"status": "needs_configuration"}
    import glob
    import tempfile
    selected = max(formats, key=lambda item: item.get("filesize") or item.get("filesize_approx") or 0)
    parsed = urlsplit(selected["url"])
    if parsed.scheme != "https" or not re.fullmatch(r"instagram\.[a-z0-9-]+\.fna\.fbcdn\.net", parsed.hostname or "", re.I):
        return {"status": "unavailable_audio_only_stream"}
    failure_stage = "audio_download"
    try:
        with tempfile.TemporaryDirectory(prefix="saq-instagram-audio-") as directory:
            os.chmod(directory, 0o700)
            options = {"quiet": True, "no_warnings": True, "noprogress": True, "format": selected["format_id"],
                       "outtmpl": os.path.join(directory, "audio.%(ext)s"), "noplaylist": True,
                       "cachedir": False, "socket_timeout": 20, "retries": 0, "fragment_retries": 0,
                       "allowed_extractors": ["Instagram$"]}
            if cookie_file:
                options["cookiefile"] = cookie_file
            with ydl_class(options) as downloader:
                downloader.download([url])
            files = glob.glob(os.path.join(directory, "audio.*"))
            if len(files) != 1:
                return {"status": "error", "stage": "audio_file", "errorType": "AudioFileCount"}
            os.chmod(files[0], 0o600)
            failure_stage = "model_load"
            model = WhisperModel(model_path, device="cpu", compute_type="int8", cpu_threads=2,
                                 num_workers=1, local_files_only=True)
            failure_stage = "transcribe_setup"
            segments, metadata = model.transcribe(files[0], task="transcribe", language=None, beam_size=1,
                                                   vad_filter=True, condition_on_previous_text=False)
            failure_stage = "segment_iteration"
            rows = []
            for segment in segments:
                text = segment.text.strip()
                if text:
                    rows.append({"start": round(segment.start, 3), "end": round(segment.end, 3), "text": text})
                if len(rows) >= 500:
                    break
            return {"status": "ready", "sourceUrl": url, "provenance": "machine_transcription:faster-whisper",
                    "model": os.path.basename(model_path), "language": metadata.language, "segments": rows}
    except Exception as error:
        error_type = type(error).__name__[:80]
        print(f"Instagram transcription failed at {failure_stage}: {error_type}", file=sys.stderr)
        return {"status": "error", "stage": failure_stage, "errorType": error_type}


import signal


def stop_for_cleanup(signum, frame):
    raise KeyboardInterrupt()


signal.signal(signal.SIGTERM, stop_for_cleanup)


def valid_instagram_cookie_file(path):
    import stat
    import http.cookiejar

    try:
        if not os.path.isabs(path):
            return False
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        try:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                    or info.st_mode & 0o077 or info.st_size > 1024 * 1024):
                return False
            from gallery_dl.util import cookiestxt_load
            with os.fdopen(fd, encoding="utf-8", closefd=False) as stream:
                cookies = list(cookiestxt_load(stream))
        finally:
            os.close(fd)
        hosts = {"instagram.com", "www.instagram.com", "i.instagram.com"}
        return bool(cookies) and all(cookie.domain.lstrip(".").lower() in hosts for cookie in cookies) and any(
            cookie.name == "sessionid" and cookie.value and (not cookie.is_expired()) for cookie in cookies)
    except (OSError, ValueError, ImportError, http.cookiejar.LoadError):
        return False


def main():
    request = json.load(sys.stdin)
    url = request.get("url", "")
    parsed = urlsplit(url)
    if (parsed.scheme != "https" or parsed.netloc not in ("instagram.com", "www.instagram.com")
            or not re.fullmatch(r"/(?:[A-Za-z0-9_.]{1,30}/)?(?:reel|p)/[A-Za-z0-9_-]{5,64}/?", parsed.path)):
        raise ValueError("Only an explicit public Instagram reel/post URL is supported")
    try:
        import yt_dlp
        from yt_dlp.version import __version__
    except ImportError:
        print(json.dumps({"status": "needs_configuration", "message": "Install connector requirements (yt-dlp)"}))
        return
    try:

        cookie_file = request.get("cookieFile")
        if request.get("transcriptOnly") and not valid_instagram_cookie_file(cookie_file or ""):
            print(json.dumps({"status": "available", "transcript": {"status": "needs_configuration"}}))
            return
        with redirect_stdout(sys.stderr):
            downloader_class = protected_downloader(yt_dlp, request.get("publicAddresses", {}), allow_audio=True)
            options = {"quiet": True, "no_warnings": True, "noprogress": True, "skip_download": True,
                       "noplaylist": True, "cachedir": False, "socket_timeout": 20,
                       "retries": 0, "extractor_retries": 0, "allowed_extractors": ["Instagram$"]}
            if cookie_file:
                options["cookiefile"] = cookie_file
            with downloader_class(options) as downloader:
                info = downloader.extract_info(url, download=False)
            if not info or info.get("_type") in ("playlist", "multi_video"):
                raise ValueError("A single post with a cover is required; playlists are not collected")
            model_path = os.environ.get("INSTAGRAM_WHISPER_MODEL_DIR")
            if request.get("transcriptOnly"):
                transcript = ({"status": "busy"} if request.get("transcriptionBusy") else
                              transcribe_audio(downloader_class, info, url, model_path, cookie_file))
                result = {"status": "available", "transcript": transcript}
            else:
                transcript = {"status": "busy" if request.get("transcriptionBusy") else "disabled"}
                subtitle_tracks = info.get("subtitles") or {}
                if not request.get("transcriptionBusy") and (model_path or any(key.split("-")[0].lower() in ("ru", "kk") for key in subtitle_tracks)):
                    transcript = transcribe_audio(downloader_class, info, url, model_path)
                thumbnails = [item for item in (info.get("thumbnails") or []) if item.get("url")]
                cover = max(thumbnails, key=lambda item: (item.get("width") or 0) * (item.get("height") or 0), default={})
                snapshot = {"schema": "instagram-post-1", "tool": "yt-dlp", "toolVersion": __version__,
                            "sourceUrl": url, "id": info.get("id"), "title": info.get("title") or "",
                            "caption": info.get("description") or "", "channel": info.get("channel"),
                            "uploader": info.get("uploader"), "uploaderId": info.get("uploader_id"),
                            "timestamp": info.get("timestamp"),
                            "cover": {"url": cover.get("url") or info.get("thumbnail"),
                                      "width": cover.get("width") or info.get("width"),
                                      "height": cover.get("height") or info.get("height")},
                            "transcript": transcript}
                result = {"status": "available", "snapshot": snapshot}
        print(json.dumps(result, ensure_ascii=False))
    except Exception:
        # Do not expose signed resource URLs, response dumps or auth advice as source prose.
        print(json.dumps({"status": "error", "message": "Instagram single-post extraction failed; no alternate account or profile fallback attempted"}))


if __name__ == "__main__":
    main()
