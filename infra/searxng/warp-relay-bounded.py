#!/usr/bin/env python3
"""Bounded SearXNG-only TCP bridge to the host's loopback WARP proxy."""
import asyncio
import ipaddress
import os

_PRIVATE_V4 = tuple(
    ipaddress.ip_network(network)
    for network in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")
)


def private_ipv4(name, default):
    value = os.environ.get(name, default)
    try:
        address = ipaddress.ip_address(value)
    except ValueError as exc:
        raise ValueError(f"{name} must be a private IPv4 address") from exc
    if not isinstance(address, ipaddress.IPv4Address) or not any(
        address in network for network in _PRIVATE_V4
    ):
        raise ValueError(f"{name} must be a private IPv4 address")
    return str(address)


LISTEN_HOST = private_ipv4("WARP_RELAY_LISTEN_HOST", "172.18.0.1")
LISTEN_PORT = 40001
ALLOWED_CLIENT = private_ipv4("WARP_RELAY_ALLOWED_CLIENT", "172.18.0.2")
TARGET = ("127.0.0.1", 40000)
MAX_CONNECTIONS = 32
CONNECT_TIMEOUT = 5
BUFFER_LIMIT = 65536


async def pipe(src, dst):
    while data := await src.read(BUFFER_LIMIT):
        dst.write(data)
        await dst.drain()
    try:
        dst.write_eof()
    except (AttributeError, OSError, RuntimeError):
        pass


async def handle(client_reader, client_writer, slots):
    peer = client_writer.get_extra_info("peername")
    if not peer or peer[0] != ALLOWED_CLIENT:
        client_writer.close()
        await client_writer.wait_closed()
        return

    if slots.locked():
        client_writer.close()
        await client_writer.wait_closed()
        return
    await slots.acquire()
    upstream_writer = None
    try:
        upstream_reader, upstream_writer = await asyncio.wait_for(
            asyncio.open_connection(*TARGET, limit=BUFFER_LIMIT), CONNECT_TIMEOUT
        )
        await asyncio.gather(
            pipe(client_reader, upstream_writer),
            pipe(upstream_reader, client_writer),
        )
    except (OSError, asyncio.TimeoutError, asyncio.IncompleteReadError):
        pass
    finally:
        for writer in (client_writer, upstream_writer):
            if writer is not None:
                writer.close()
        for writer in (client_writer, upstream_writer):
            if writer is not None:
                try:
                    await writer.wait_closed()
                except OSError:
                    pass
        slots.release()


async def main():
    slots = asyncio.Semaphore(MAX_CONNECTIONS)
    server = await asyncio.start_server(
        lambda r, w: handle(r, w, slots),
        LISTEN_HOST,
        LISTEN_PORT,
        limit=BUFFER_LIMIT,
        backlog=32,
    )
    print(
        f"WARP relay listening on {LISTEN_HOST}:{LISTEN_PORT}; "
        f"client={ALLOWED_CLIENT} target={TARGET[0]}:{TARGET[1]} max={MAX_CONNECTIONS}",
        flush=True,
    )
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
