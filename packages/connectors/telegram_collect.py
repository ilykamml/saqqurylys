"""Bounded Telethon history, or explicit operator-only interactive authorization."""
import asyncio
import json
import os
from pathlib import Path
import re
import sys
from datetime import datetime, timezone
from urllib.parse import urlsplit


def configuration():
    api_id = os.environ.get("TELEGRAM_API_ID", "")
    api_hash = os.environ.get("TELEGRAM_API_HASH", "")
    raw_session = os.environ.get("TELEGRAM_SESSION_PATH", "")
    if not re.fullmatch(r"[1-9][0-9]{0,10}", api_id) or not re.fullmatch(r"[a-fA-F0-9]{32}", api_hash) or not raw_session:
        return None
    session = Path(raw_session).expanduser()
    root = Path(os.environ.get("SAQ_ROOT_DIR", Path(__file__).resolve().parents[2])).resolve()
    if not session.is_absolute() or session.suffix != ".session" or session.resolve().is_relative_to(root):
        return None
    return int(api_id), api_hash, session


def emit(status, message, posts=None, before=None):
    result = dict(status=status, message=message, fetchedAt=datetime.now(timezone.utc).isoformat(), posts=posts or [])
    if before is not None:
        result["before"] = str(before)
    output = json.dumps(result, ensure_ascii=False).encode("utf-8")
    if len(output) > 8 * 1024 * 1024:
        return emit("error", "Telethon output exceeded 8 MiB")
    sys.stdout.buffer.write(output)


def public_link(value):
    try:
        url = urlsplit(value)
        if url.scheme in ("http", "https") and url.hostname and not url.username and not url.password:
            return value
    except ValueError:
        pass
    return None


async def collect():
    config = configuration()
    if not config:
        return emit("needs_configuration", "Set TELEGRAM_API_ID, TELEGRAM_API_HASH and absolute TELEGRAM_SESSION_PATH outside the repository; authorize once with telegram_collect.py --authorize")
    api_id, api_hash, session = config
    if not session.is_file():
        return emit("needs_configuration", "Operator session file is missing; run telegram_collect.py --authorize once outside collection")
    if session.stat().st_mode & 0o077:
        return emit("needs_configuration", "Operator session permissions must be 0600")
    try:
        from telethon import TelegramClient, errors, types
    except ImportError:
        return emit("needs_configuration", "Install packages/connectors/requirements-telegram.txt in the configured Python runtime")
    request = json.loads(sys.stdin.buffer.read(4097))
    channel, query = request.get("channel", ""), request.get("query", "")
    before, limit = request.get("before"), request.get("limit", 100)
    if not re.fullmatch(r"[A-Za-z0-9_]{5,32}", channel) or not isinstance(query, str) or len(query) > 200 or not isinstance(limit, int) or not 1 <= limit <= 100 or (before is not None and not re.fullmatch(r"[0-9]{1,12}", before)):
        return emit("error", "Invalid bounded channel history request")
    client = TelegramClient(str(session), api_id, api_hash, timeout=10, request_retries=0, connection_retries=0, flood_sleep_threshold=0)
    try:
        await client.connect()
        if not await client.is_user_authorized():
            return emit("needs_authentication", "Session is not authorized; operator must run telegram_collect.py --authorize")
        entity = await client.get_entity(channel)
        if not isinstance(entity, types.Channel) or not entity.username or entity.username.lower() != channel.lower():
            return emit("forbidden", "Requested public channel identity is not confirmed by Telegram")
        messages = await client.get_messages(entity, limit=limit + 1, offset_id=int(before or 0), search=query or None)
        page = messages[:limit]
        posts = []
        for message in page:
            if not isinstance(message, types.Message):
                continue
            text = message.message or ""
            if len(text) > 200_000:
                return emit("error", "Telegram message exceeds text bound")
            destinations = []
            for item in message.entities or []:
                value = getattr(item, "url", None)
                if isinstance(item, types.MessageEntityUrl):
                    value = text.encode("utf-16-le")[item.offset * 2:(item.offset + item.length) * 2].decode("utf-16-le")
                if value and public_link(value) and value not in destinations and len(destinations) < 100:
                    destinations.append(value)
            forward = message.fwd_from
            forward_url = None
            if forward and isinstance(forward.from_id, types.PeerChannel) and forward.channel_post:
                forward_url = f"https://t.me/c/{forward.from_id.channel_id}/{forward.channel_post}"
            media = []
            if message.photo:
                media.append(dict(type="image", url=None))
            elif message.document:
                media.append(dict(type="video" if message.video else "audio" if message.audio or message.voice else "document", url=None))
            posts.append(dict(id=str(message.id), channel=entity.username, text=text, url=f"https://t.me/{entity.username}/{message.id}",
                              publishedAt=message.date.isoformat() if message.date else None,
                              author=message.post_author or None, channelName=entity.title or None,
                              forwardUrl=forward_url, forwardName=forward.from_name if forward else None,
                              destinationUrls=destinations, media=media))
        emit("available", "Authorized accessible-channel history read via Telethon; completeness is not established", posts,
             page[-1].id if len(messages) > limit and page else None)
    except errors.FloodWaitError:
        emit("rate_limited", "Telegram requested a flood wait; collection stopped without retry")
    except (errors.ChannelPrivateError, errors.ChatAdminRequiredError):
        emit("forbidden", "Configured account cannot access this channel")
    except errors.UnauthorizedError:
        emit("needs_authentication", "Telegram session authorization is unavailable; operator action required")
    except (errors.UsernameInvalidError, errors.UsernameNotOccupiedError, ValueError):
        emit("forbidden", "Requested channel could not be resolved by the configured account")
    except Exception:
        emit("error", "Telethon collection failed; no fallback or empty-history claim")
    finally:
        await client.disconnect()


async def authorize():
    config = configuration()
    if not config:
        raise SystemExit("Configure API credentials and an absolute .session path outside the repository first")
    if not sys.stdin.isatty():
        raise SystemExit("Authorization requires an operator terminal; never run inside a collector")
    from telethon import TelegramClient
    api_id, api_hash, session = config
    os.umask(0o077)
    session.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    client = TelegramClient(str(session), api_id, api_hash)
    try:
        await client.start()
        session.chmod(0o600)
        print("Operator session authorized; session contents are never printed.")
    finally:
        await client.disconnect()


if __name__ == "__main__":
    asyncio.run(authorize() if sys.argv[1:] == ["--authorize"] else asyncio.wait_for(collect(), timeout=40))
