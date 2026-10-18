"""Bounded in-memory libarchive reader; never materializes archive paths on disk."""
import base64
import hashlib
import json
import re
import resource
import sys

import libarchive

MAX_INPUT = 16 * 1024 * 1024
MAX_MEMBER = 32 * 1024 * 1024
MAX_TOTAL = 64 * 1024 * 1024
MAX_ENTRIES = 64
MAX_DEPTH = 12


def main():
    # Bound native decoder allocations as well as bytes returned to the caller.
    resource.setrlimit(resource.RLIMIT_AS, (512 * 1024 * 1024, 512 * 1024 * 1024))
    resource.setrlimit(resource.RLIMIT_CPU, (60, 60))
    data = sys.stdin.buffer.read(MAX_INPUT + 1)
    result = {"members": [], "warnings": [], "complete": True}
    if not data or len(data) > MAX_INPUT:
        raise ValueError("Archive input is empty or exceeds 16 MiB")
    total = 0
    try:
        with libarchive.memory_reader(data) as archive:
            for index, entry in enumerate(archive):
                if index >= MAX_ENTRIES:
                    result["warnings"].append("Archive entry count limit reached; remaining entries unread")
                    result["complete"] = False
                    break
                path = entry.pathname
                member = {"index": index, "path": path if isinstance(path, str) else repr(path), "status": "unsupported"}
                result["members"].append(member)
                parts = path.replace("\\", "/").split("/") if isinstance(path, str) else []
                unsafe = (not parts or len(path) > 2048 or path.startswith(("/", "\\"))
                          or re.match(r"^[a-zA-Z]:", path) or any(p in ("..", ".") for p in parts)
                          or any(ord(c) < 32 or ord(c) == 127 for c in path) or len(parts) > MAX_DEPTH)
                if unsafe or entry.issym or entry.islnk or not (entry.isreg or entry.isdir):
                    member.update(status="rejected", reason="Unsafe path, path depth, link or special entry")
                    result["complete"] = False
                    continue
                if entry.isdir:
                    member["status"] = "directory"
                    continue
                if entry.size is not None and (entry.size > MAX_MEMBER or total + entry.size > MAX_TOTAL):
                    member.update(status="budget_limited", reason="Archive member or total output byte limit reached")
                    result["complete"] = False
                    break
                chunks = []
                size = 0
                digest = hashlib.sha256()
                try:
                    for block in entry.get_blocks(64 * 1024):
                        size += len(block)
                        total += len(block)
                        if size > MAX_MEMBER or total > MAX_TOTAL:
                            member.update(status="budget_limited", reason="Archive decompressed output byte limit reached")
                            result["complete"] = False
                            break
                        digest.update(block)
                        chunks.append(block)
                    if member["status"] == "budget_limited":
                        break
                except Exception as error:
                    member.update(status="unreadable", reason=str(error)[:1000])
                    result["complete"] = False
                    # libarchive may not recover after encrypted/corrupt data.
                    raise
                content = b"".join(chunks)
                member.update(sha256=digest.hexdigest(), byteLength=size)
                suffix = path.rsplit(".", 1)[-1].lower()
                media = "application/pdf" if content.startswith(b"%PDF-") else {
                    "txt": "text/plain", "md": "text/markdown", "csv": "text/csv",
                    "html": "text/html", "htm": "text/html",
                    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                }.get(suffix)
                if media:
                    member.update(status="read", mediaType=media, body=base64.b64encode(content).decode("ascii"))
                else:
                    member["reason"] = "Unsupported member document type (nested archives are not expanded)"
                    result["complete"] = False
    except Exception as error:
        result["complete"] = False
        result["warnings"].append("Archive reading stopped; encrypted, unsupported or corrupt entries may remain unread: " + str(error)[:1000])
    json.dump(result, sys.stdout, ensure_ascii=True)


if __name__ == "__main__":
    main()
