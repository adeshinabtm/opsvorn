"""Repository URL and commit for source-code links, read from settings or the ``.git`` directory.

No ``git`` subprocess: the work tree is found by walking up from the main script and the working
directory, then ``HEAD``, loose refs, ``packed-refs`` and the ``origin`` remote are read from
disk (worktrees and submodules with a ``.git`` file are followed). Credentials are stripped from
the URL before it leaves the process.
"""

from __future__ import annotations

import os
import re
import sys
from typing import List, Optional, Tuple
from urllib.parse import urlsplit, urlunsplit

_SHA = re.compile(r"^[0-9a-fA-F]{7,64}$")


class VcsInfo:
    __slots__ = ("repository_url", "commit_sha", "root")

    def __init__(self, repository_url: Optional[str], commit_sha: Optional[str], root: Optional[str]) -> None:
        self.repository_url = repository_url
        self.commit_sha = commit_sha
        self.root = root

    def __repr__(self) -> str:
        return "VcsInfo(%r, %r, %r)" % (self.repository_url, self.commit_sha, self.root)


def strip_credentials(url: str) -> str:
    """``https://user:token@host/x`` -> ``https://host/x`` (scp-style ``git@host:x`` is kept)."""
    url = url.strip()
    if "://" not in url:
        return url
    try:
        parts = urlsplit(url)
    except ValueError:
        return url
    if "@" not in parts.netloc:
        return url
    host = parts.netloc.rsplit("@", 1)[1]
    user = parts.netloc.rsplit("@", 1)[0]
    if parts.scheme in ("ssh", "git+ssh") and ":" not in user:
        host = user + "@" + host  # ssh://git@host/x carries no secret
    return urlunsplit((parts.scheme, host, parts.path, parts.query, parts.fragment))


def _read(path: str, limit: int = 1 << 20) -> Optional[str]:
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            return f.read(limit)
    except OSError:
        return None


def find_git_dir(start_dirs: List[str]) -> Optional[Tuple[str, str, str]]:
    """``(work tree root, git dir, common dir)`` for the first repository above ``start_dirs``."""
    seen = set()
    for start in start_dirs:
        d = os.path.abspath(start)
        for _ in range(64):
            if d in seen:
                break
            seen.add(d)
            dot_git = os.path.join(d, ".git")
            if os.path.isdir(dot_git):
                return d, dot_git, _common_dir(dot_git)
            if os.path.isfile(dot_git):
                text = _read(dot_git, 4096) or ""
                m = re.match(r"\s*gitdir:\s*(.+?)\s*$", text, re.MULTILINE)
                if m:
                    git_dir = m.group(1)
                    if not os.path.isabs(git_dir):
                        git_dir = os.path.normpath(os.path.join(d, git_dir))
                    if os.path.isdir(git_dir):
                        return d, git_dir, _common_dir(git_dir)
            parent = os.path.dirname(d)
            if parent == d:
                break
            d = parent
    return None


def _common_dir(git_dir: str) -> str:
    text = _read(os.path.join(git_dir, "commondir"), 4096)
    if text and text.strip():
        common = text.strip()
        if not os.path.isabs(common):
            common = os.path.normpath(os.path.join(git_dir, common))
        if os.path.isdir(common):
            return common
    return git_dir


def head_commit(git_dir: str, common_dir: str) -> Optional[str]:
    head = (_read(os.path.join(git_dir, "HEAD"), 4096) or "").strip()
    if not head:
        return None
    if not head.startswith("ref:"):
        return head.lower() if _SHA.match(head) else None
    ref = head[4:].strip()
    for base in (git_dir, common_dir):
        sha = (_read(os.path.join(base, *ref.split("/")), 4096) or "").strip()
        if _SHA.match(sha):
            return sha.lower()
    packed = _read(os.path.join(common_dir, "packed-refs")) or ""
    for line in packed.splitlines():
        if line.startswith("#") or line.startswith("^"):
            continue
        parts = line.split(" ", 1)
        if len(parts) == 2 and parts[1].strip() == ref and _SHA.match(parts[0]):
            return parts[0].lower()
    return None


def origin_url(common_dir: str) -> Optional[str]:
    text = _read(os.path.join(common_dir, "config"))
    if not text:
        return None
    section = None
    first_url = None
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line[0] in "#;":
            continue
        if line.startswith("["):
            section = line
            continue
        if section and section.startswith("[remote ") and "=" in line:
            key, value = line.split("=", 1)
            if key.strip().lower() == "url":
                url = value.strip().strip('"')
                if section.replace(" ", "") == '[remote"origin"]':
                    return url
                if first_url is None:
                    first_url = url
    return first_url


def _start_dirs() -> List[str]:
    dirs: List[str] = []
    try:
        main = sys.argv[0] if sys.argv else ""
        if main and main not in ("-c", "-m", "-") and os.path.exists(main):
            dirs.append(os.path.dirname(os.path.abspath(main)))
    except Exception:
        pass
    try:
        dirs.append(os.getcwd())
    except OSError:
        pass
    return dirs


def detect(repository_url: Optional[str] = None, commit_sha: Optional[str] = None, start_dirs: Optional[List[str]] = None) -> VcsInfo:
    """Settings win; missing values come from the nearest ``.git`` (never raises)."""
    root: Optional[str] = None
    try:
        found = find_git_dir(_start_dirs() if start_dirs is None else start_dirs)
        if found is not None:
            root, git_dir, common = found
            if not commit_sha:
                commit_sha = head_commit(git_dir, common)
            if not repository_url:
                repository_url = origin_url(common)
    except Exception:
        pass
    url = strip_credentials(repository_url) if repository_url else None
    return VcsInfo(url or None, (commit_sha or "").strip() or None, root)
