"""HTTP client wrapping httpx with sync and async variants.

Supports an optional injected ``httpx.Client`` / ``httpx.AsyncClient`` for
connection pooling and retry logic for idempotent methods (GET, DELETE).
"""

from __future__ import annotations

import asyncio
from asyncio import TimeoutError as _AsyncTimeout
from asyncio import wait_for as _wait_for
import contextlib
import contextvars
import json as json_module
import os
import random
import re
import sys
import threading
import time
from collections.abc import AsyncIterable, AsyncIterator, Callable, Iterable, Iterator
from email.utils import parsedate_to_datetime
from typing import Any

import httpx

from .errors import SandboxError, SandboxTimeoutError, ValidationError, map_api_error

DEFAULT_TIMEOUT = 30.0

_shared_lock = threading.Lock()
_shared: httpx.Client | None = None


def shared_client() -> httpx.Client:
    """The process's pooled client, so calls reuse open connections instead of
    each paying a TCP and TLS handshake. Connections are uncapped so long-lived
    streams never starve other calls; only idle ones are capped."""
    global _shared
    with _shared_lock:
        if _shared is None:
            _shared = httpx.Client(
                timeout=DEFAULT_TIMEOUT,
                limits=httpx.Limits(max_connections=None, max_keepalive_connections=20),
            )
        return _shared


def _reset_shared_client() -> None:
    """A forked child must not reuse the parent's pooled sockets, nor inherit
    the lock held by a parent thread that no longer exists."""
    global _shared, _shared_lock
    _shared = None
    _shared_lock = threading.Lock()


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_reset_shared_client)

_async_pool: contextvars.ContextVar[httpx.AsyncClient | None] = contextvars.ContextVar(
    "superserve_async_pool", default=None
)


@contextlib.contextmanager
def using_async_client(client: httpx.AsyncClient) -> Iterator[None]:
    """Serve the calls a sandbox hands to other classes from the sandbox's own
    client, unless a pool is already open."""
    if _async_pool.get() is not None:
        yield
        return
    token = _async_pool.set(client)
    try:
        yield
    finally:
        _async_pool.reset(token)


@contextlib.asynccontextmanager
async def async_connection_pool() -> AsyncIterator[None]:
    """Reuse connections across async SDK calls made inside the block, and
    close them when it ends. Outside one, each call that is not made on an
    ``AsyncSandbox`` opens its own connection.

    Example::

        async with superserve.async_connection_pool():
            sandbox = await AsyncSandbox.create(name="demo")
            snapshots = await AsyncSnapshot.list(sandbox.id)
    """
    async with httpx.AsyncClient(
        timeout=DEFAULT_TIMEOUT,
        limits=httpx.Limits(max_connections=None, max_keepalive_connections=20),
    ) as client:
        token = _async_pool.set(client)
        try:
            yield
        finally:
            _async_pool.reset(token)


# How long pause() waits, across every request it makes; each request still
# gets the ordinary timeout.
DEFAULT_PAUSE_TIMEOUT = 300.0
# Status checks while a waited pause is young: most pauses finish within a
# second or two, so the first checks are close together; after this window the
# caller's poll interval applies.
PAUSE_FAST_POLL_S = 0.05
PAUSE_FAST_POLL_WINDOW_S = 2.0


DEFAULT_PAUSE_POLL_S = 1.0

# A pause still finishing when connect() asks: past its own wait the server
# answers sandbox_pausing with Retry-After, and the pause lands shortly after.
ACTIVATE_PAUSING_RETRY_S = 1.0
ACTIVATE_PAUSING_WAIT_S = 30.0


def pause_poll_delay(elapsed: float, poll_interval_s: float | None) -> float:
    """The SDK's own cadence when the caller set no interval: fast checks while
    the pause is young, then every second. A caller's interval is used as given."""
    if poll_interval_s is not None:
        return poll_interval_s
    if elapsed < PAUSE_FAST_POLL_WINDOW_S:
        return PAUSE_FAST_POLL_S
    return DEFAULT_PAUSE_POLL_S


DEFAULT_MAX_DOWNLOAD_BYTES = (
    2 * 1024 * 1024 * 1024
)  # 2 GiB; matches boxd's server-side zip cap

SDK_VERSION = "0.15.0"
USER_AGENT = (
    f"superserve-python/{SDK_VERSION} "
    f"(python/{sys.version_info.major}.{sys.version_info.minor})"
)

# Retry tuning
_MAX_ATTEMPTS = 3
_CONFLICT_MAX_ATTEMPTS = 11
_BASE_BACKOFF = 0.1
_MAX_BACKOFF = 30.0
_RETRY_STATUS_CODES = {429, 502, 503, 504}
_IDEMPOTENT_METHODS = {"GET", "DELETE"}
_RETRY_CONNECTION_EXCEPTIONS = (
    httpx.ConnectError,
    httpx.ReadError,
    httpx.RemoteProtocolError,
)


def _default_headers(
    extra: dict[str, str], content_type: str | None = None
) -> dict[str, str]:
    """Merge SDK defaults with caller-supplied headers.

    Caller-supplied headers override defaults.
    """
    defaults: dict[str, str] = {"User-Agent": USER_AGENT}
    if content_type is not None:
        defaults["Content-Type"] = content_type
    defaults.update(extra)
    return defaults


def _compute_backoff(attempt: int) -> float:
    """Exponential backoff: 100ms, 200ms, 400ms with ±20% jitter, capped."""
    base = _BASE_BACKOFF * (2**attempt)
    jitter = base * (0.8 + random.random() * 0.4)
    return float(min(jitter, _MAX_BACKOFF))


def _parse_retry_after(value: str | None) -> float | None:
    """Parse Retry-After header (seconds or HTTP-date). Returns seconds or None."""
    if not value:
        return None
    value = value.strip()
    try:
        seconds = float(value)
        return max(0.0, seconds)
    except ValueError:
        pass
    try:
        dt = parsedate_to_datetime(value)
    except (TypeError, ValueError):
        return None
    try:
        import datetime as _dt

        # If HTTP-date has no tz, assume UTC (per RFC 7231) — compare against now in UTC
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=_dt.timezone.utc)
        now = _dt.datetime.now(tz=_dt.timezone.utc)
        delta = (dt - now).total_seconds()
    except Exception:
        return None
    return max(0.0, delta)


def _should_retry_status(method: str, status_code: int) -> bool:
    return method.upper() in _IDEMPOTENT_METHODS and status_code in _RETRY_STATUS_CODES


def _build_error_body(response: httpx.Response) -> dict[str, Any]:
    try:
        parsed = response.json()
        if isinstance(parsed, dict):
            return parsed
    except Exception:
        pass
    # These exact legacy proxy responses are emitted before dispatch.
    if (
        response.status_code == 503
        and response.headers.get("content-type", "").startswith("text/plain")
        and response.headers.get("x-content-type-options") == "nosniff"
        and response.text in ("sandbox is paused\n", "sandbox is stopped\n")
    ):
        return {
            "error": {"code": "sandbox_unavailable", "message": response.text.strip()}
        }
    return {
        "error": {
            "message": response.text[:500] or f"API error ({response.status_code})"
        }
    }


def _decoded_headers(headers: httpx.Headers) -> httpx.Headers:
    """Headers for a Response rebuilt from already-decoded chunks: ``iter_bytes``
    has applied Content-Encoding, so leaving it (and the wire length) would
    make httpx decompress the body a second time."""
    out = httpx.Headers(headers)
    out.pop("content-encoding", None)
    out.pop("content-length", None)
    return out


def _read_capped(chunks: Iterable[bytes], max_bytes: int) -> bytes:
    """Accumulate byte ``chunks`` into a buffer, enforcing a hard size cap.

    Raises ``ValidationError`` as soon as the accumulated length exceeds
    ``max_bytes`` so a hostile/unbounded response cannot exhaust memory.
    """
    buf = bytearray()
    for chunk in chunks:
        buf.extend(chunk)
        if len(buf) > max_bytes:
            raise ValidationError(
                f"Download exceeds the maximum size of {max_bytes} bytes"
            )
    return bytes(buf)


async def _aread_capped(achunks: AsyncIterable[bytes], max_bytes: int) -> bytes:
    """Async variant of ``_read_capped``."""
    buf = bytearray()
    async for chunk in achunks:
        buf.extend(chunk)
        if len(buf) > max_bytes:
            raise ValidationError(
                f"Download exceeds the maximum size of {max_bytes} bytes"
            )
    return bytes(buf)


# ---------------------------------------------------------------------------
# Sync
# ---------------------------------------------------------------------------


class DeadlineExceeded(SandboxTimeoutError):
    """The operation deadline passed while a request, retry wait, or response
    was still in progress."""


def _attempt_timeout(timeout: float, deadline: float | None) -> float:
    """Per-attempt timeout that also stops at the operation deadline."""
    if deadline is None:
        return timeout
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise DeadlineExceeded("Operation deadline exceeded")
    return min(timeout, remaining)


def _retry_delay(delay: float, deadline: float | None) -> float:
    """A retry wait that would end past the deadline is not worth starting."""
    if deadline is not None and time.monotonic() + delay >= deadline:
        raise DeadlineExceeded("Operation deadline exceeded")
    return delay


def _check_deadline(deadline: float | None) -> None:
    if deadline is not None and time.monotonic() >= deadline:
        raise DeadlineExceeded("Operation deadline exceeded")


def _read_within(
    client: httpx.Client,
    method: str,
    url: str,
    *,
    headers: dict[str, str],
    json_body: Any | None,
    timeout: float,
    deadline: float | None,
    max_bytes: int | None = None,
) -> httpx.Response:
    """One attempt. With a deadline the whole exchange, headers and body, runs
    on a worker and the caller waits only for what is left of the deadline:
    the HTTP timeout bounds inactivity, not wall time, and a blocking read
    cannot be interrupted. The worker is a daemon thread, so one that outlives
    the deadline never pins the process; it winds down on its own read
    timeout."""
    if deadline is None and max_bytes is None:
        return client.request(
            method, url, headers=headers, json=json_body, timeout=timeout
        )

    def exchange() -> httpx.Response:
        with client.stream(
            method, url, headers=headers, json=json_body, timeout=timeout
        ) as streamed:
            parts: list[bytes] = []
            total = 0
            for chunk in streamed.iter_bytes():
                parts.append(chunk)
                total += len(chunk)
                if max_bytes is not None and total > max_bytes:
                    raise ValidationError(
                        f"Response body exceeds the maximum size of {max_bytes} bytes"
                    )
                if deadline is not None:
                    _check_deadline(deadline)
            return httpx.Response(
                streamed.status_code,
                headers=_decoded_headers(streamed.headers),
                content=b"".join(parts),
                request=streamed.request,
            )

    if deadline is None:
        return exchange()
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise DeadlineExceeded("Operation deadline exceeded")
    outcome: list[httpx.Response | Exception] = []

    def run() -> None:
        try:
            outcome.append(exchange())
        except Exception as exc:
            outcome.append(exc)

    worker = threading.Thread(target=run, daemon=True)
    worker.start()
    worker.join(remaining)
    if not outcome:
        raise DeadlineExceeded("Operation deadline exceeded")
    result = outcome[0]
    if isinstance(result, Exception):
        raise result
    return result


async def _async_read_within(
    client: httpx.AsyncClient,
    method: str,
    url: str,
    *,
    headers: dict[str, str],
    json_body: Any | None,
    timeout: float,
    deadline: float | None,
    max_bytes: int | None = None,
) -> httpx.Response:
    """Async variant of ``_read_within``: the whole exchange runs under one
    wall-clock wait and is cancelled at the deadline."""
    if deadline is None and max_bytes is None:
        return await client.request(
            method, url, headers=headers, json=json_body, timeout=timeout
        )

    async def exchange() -> httpx.Response:
        async with client.stream(
            method, url, headers=headers, json=json_body, timeout=timeout
        ) as streamed:
            parts: list[bytes] = []
            total = 0
            async for chunk in streamed.aiter_bytes():
                parts.append(chunk)
                total += len(chunk)
                if max_bytes is not None and total > max_bytes:
                    raise ValidationError(
                        f"Response body exceeds the maximum size of {max_bytes} bytes"
                    )
                if deadline is not None:
                    _check_deadline(deadline)
            return httpx.Response(
                streamed.status_code,
                headers=_decoded_headers(streamed.headers),
                content=b"".join(parts),
                request=streamed.request,
            )

    if deadline is None:
        return await exchange()
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise DeadlineExceeded("Operation deadline exceeded")
    try:
        return await _wait_for(exchange(), remaining)
    except _AsyncTimeout as exc:
        raise DeadlineExceeded("Operation deadline exceeded") from exc


def _do_request_with_retry(
    method: str,
    url: str,
    *,
    headers: dict[str, str],
    json_body: Any | None = None,
    timeout: float = DEFAULT_TIMEOUT,
    budget: float | None = None,
    client: httpx.Client | None = None,
    retry_conflict: bool = False,
    max_bytes: int | None = None,
) -> httpx.Response:
    """Perform an HTTP request with retry for idempotent methods.

    ``budget`` (seconds) bounds the whole call: every attempt, every retry
    wait, and the response itself.

    Retries on 429/502/503/504 and on transient connection errors
    (``httpx.ConnectError``, ``httpx.ReadError``, ``httpx.RemoteProtocolError``).
    Never retries non-idempotent methods.
    """
    deadline = None if budget is None else time.monotonic() + budget
    if client is None:
        client = shared_client()
    assert client is not None

    method_upper = method.upper()
    last_exc: BaseException | None = None

    max_attempts = _MAX_ATTEMPTS
    for attempt in range(_CONFLICT_MAX_ATTEMPTS):
        attempt_timeout = _attempt_timeout(timeout, deadline)
        try:
            response = _read_within(
                client,
                method_upper,
                url,
                headers=headers,
                json_body=json_body,
                timeout=attempt_timeout,
                deadline=deadline,
                max_bytes=max_bytes,
            )
        except httpx.TimeoutException as exc:
            _check_deadline(deadline)
            raise SandboxTimeoutError(
                f"Request timed out after {attempt_timeout}s"
            ) from exc
        except _RETRY_CONNECTION_EXCEPTIONS as exc:
            last_exc = exc
            if method_upper not in _IDEMPOTENT_METHODS or attempt >= max_attempts - 1:
                raise SandboxError(f"Network error: {exc}") from exc
            time.sleep(_retry_delay(_compute_backoff(attempt), deadline))
            continue
        except httpx.HTTPError as exc:
            raise SandboxError(f"Network error: {exc}") from exc

        # A self-clearing 409 is retried only on an idempotent method, like
        # every other retry here; the flag never overrides that.
        retry_this_conflict = (
            retry_conflict
            and response.status_code == 409
            and method_upper in _IDEMPOTENT_METHODS
        )
        if retry_this_conflict:
            max_attempts = _CONFLICT_MAX_ATTEMPTS

        is_retryable = (
            _should_retry_status(method_upper, response.status_code)
            or retry_this_conflict
        )

        if is_retryable and attempt < max_attempts - 1:
            delay: float
            if response.status_code == 429:
                retry_after = _parse_retry_after(response.headers.get("Retry-After"))
                delay = (
                    min(retry_after, _MAX_BACKOFF)
                    if retry_after is not None
                    else _compute_backoff(attempt)
                )
            else:
                delay = _compute_backoff(attempt)
            response.close()
            delay = _retry_delay(delay, deadline)
            if delay > 0:
                time.sleep(delay)
            continue

        _check_deadline(deadline)
        return response

    # Should not reach here unless all attempts failed to a connection error
    if last_exc is not None:
        raise SandboxError(f"Network error: {last_exc}") from last_exc
    raise SandboxError("Request failed after retries")


def api_request(
    method: str,
    url: str,
    *,
    headers: dict[str, str],
    json_body: Any | None = None,
    timeout: float = DEFAULT_TIMEOUT,
    budget: float | None = None,
    client: httpx.Client | None = None,
    retry_conflict: bool = False,
    max_bytes: int | None = None,
) -> Any:
    """Make a JSON API request. Returns parsed response body or None for 204."""
    merged = _default_headers(headers, content_type="application/json")
    response = _do_request_with_retry(
        method,
        url,
        headers=merged,
        json_body=json_body,
        timeout=timeout,
        budget=budget,
        client=client,
        retry_conflict=retry_conflict,
        max_bytes=max_bytes,
    )

    # A 202 may carry no body either.
    if response.status_code == 204 or (response.is_success and not response.content):
        return None

    if not response.is_success:
        raise map_api_error(response.status_code, _build_error_body(response))

    return response.json()


def upload_bytes(
    url: str,
    *,
    headers: dict[str, str],
    content: bytes,
    timeout: float = DEFAULT_TIMEOUT,
    client: httpx.Client | None = None,
) -> None:
    """Upload raw bytes to data plane. POST — no retries."""
    if client is None:
        client = shared_client()
    assert client is not None

    merged = _default_headers(headers, content_type="application/octet-stream")
    try:
        response = client.post(url, headers=merged, content=content, timeout=timeout)
    except httpx.TimeoutException as exc:
        raise SandboxTimeoutError(f"Upload timed out after {timeout}s") from exc
    except httpx.HTTPError as exc:
        raise SandboxError(f"Upload error: {exc}") from exc

    if not response.is_success:
        raise map_api_error(response.status_code, _build_error_body(response))


def download_bytes(
    url: str,
    *,
    headers: dict[str, str],
    timeout: float = DEFAULT_TIMEOUT,
    client: httpx.Client | None = None,
    max_bytes: int = DEFAULT_MAX_DOWNLOAD_BYTES,
) -> bytes:
    """Download raw bytes from data plane. GET — retries on transient failures.

    Streams the response body and enforces a ``max_bytes`` cap, raising
    ``ValidationError`` and dropping the connection as soon as the body exceeds
    it -- so a hostile/unbounded response cannot exhaust memory.
    """
    if client is None:
        client = shared_client()
    assert client is not None

    merged = _default_headers(headers)
    last_exc: BaseException | None = None

    for attempt in range(_MAX_ATTEMPTS):
        try:
            with client.stream("GET", url, headers=merged, timeout=timeout) as response:
                if (
                    _should_retry_status("GET", response.status_code)
                    and attempt < _MAX_ATTEMPTS - 1
                ):
                    delay: float
                    if response.status_code == 429:
                        retry_after = _parse_retry_after(
                            response.headers.get("Retry-After")
                        )
                        delay = (
                            min(retry_after, _MAX_BACKOFF)
                            if retry_after is not None
                            else _compute_backoff(attempt)
                        )
                    else:
                        delay = _compute_backoff(attempt)
                    # Stream closed by the context manager on continue.
                    if delay > 0:
                        time.sleep(delay)
                    continue

                if not response.is_success:
                    response.read()
                    raise map_api_error(
                        response.status_code, _build_error_body(response)
                    )

                # Raising inside the `with` block (cap exceeded) closes the
                # stream, dropping the connection to the sandbox.
                return _read_capped(response.iter_bytes(), max_bytes)
        except httpx.TimeoutException as exc:
            raise SandboxTimeoutError(f"Request timed out after {timeout}s") from exc
        except _RETRY_CONNECTION_EXCEPTIONS as exc:
            last_exc = exc
            if attempt == _MAX_ATTEMPTS - 1:
                raise SandboxError(f"Network error: {exc}") from exc
            time.sleep(_compute_backoff(attempt))
            continue
        except httpx.HTTPError as exc:
            raise SandboxError(f"Network error: {exc}") from exc

    if last_exc is not None:
        raise SandboxError(f"Network error: {last_exc}") from last_exc
    raise SandboxError("Request failed after retries")


_SSE_LINE_END = re.compile(r"\r\n|\r|\n")


class _SSELineSplitter:
    """Splits decoded SSE text into lines at LF, CRLF and CR only.

    httpx's ``iter_lines`` also breaks on U+0085, U+2028, U+2029 and the other
    ``str.splitlines`` separators, which JSON may hold unescaped. Each chunk is
    scanned once; an unfinished line is kept as a list of pieces so a long line
    arriving in many chunks is joined only once.
    """

    def __init__(self) -> None:
        self._pending: list[str] = []
        self._after_cr = False

    def feed(self, text: str) -> list[str]:
        if not text:
            return []
        start = 0
        if self._after_cr and text[0] == "\n":
            start = 1  # second half of a CRLF split across chunks
        self._after_cr = text[-1] == "\r"
        lines: list[str] = []
        for match in _SSE_LINE_END.finditer(text, start):
            self._pending.append(text[start : match.start()])
            lines.append("".join(self._pending))
            self._pending = []
            start = match.end()
        if start < len(text):
            self._pending.append(text[start:])
        return lines

    def flush(self) -> list[str]:
        """The last line, if the stream ended without a line ending."""
        if not self._pending:
            return []
        line = "".join(self._pending)
        self._pending = []
        return [line]


def _iter_sse_lines(chunks: Iterable[str]) -> Iterator[str]:
    splitter = _SSELineSplitter()
    for chunk in chunks:
        yield from splitter.feed(chunk)
    yield from splitter.flush()


async def _aiter_sse_lines(chunks: AsyncIterable[str]) -> AsyncIterator[str]:
    splitter = _SSELineSplitter()
    async for chunk in chunks:
        for line in splitter.feed(chunk):
            yield line
    for line in splitter.flush():
        yield line


def stream_sse(
    url: str,
    *,
    headers: dict[str, str],
    json_body: Any,
    method: str = "POST",
    timeout: float = 300.0,
    on_event: Callable[[dict[str, Any]], None],
    client: httpx.Client | None = None,
) -> None:
    """Consume an SSE stream. Supports both POST (with body) and GET (no body). No retries."""
    if client is None:
        client = shared_client()
    assert client is not None

    merged = _default_headers(
        headers,
        content_type="application/json" if method == "POST" else None,
    )
    stream_kwargs: dict[str, Any] = {"headers": merged, "timeout": timeout}
    if method == "POST":
        stream_kwargs["json"] = json_body

    try:
        with client.stream(method, url, **stream_kwargs) as response:
            if not response.is_success:
                response.read()
                raise map_api_error(response.status_code, _build_error_body(response))

            for line in _iter_sse_lines(response.iter_text()):
                # SSE spec: `data:` with optional leading space on the value.
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if not data or data == "[DONE]":
                    continue
                try:
                    event = json_module.loads(data)
                    on_event(event)
                except json_module.JSONDecodeError:
                    pass
    except SandboxError:
        raise
    except httpx.TimeoutException as exc:
        raise SandboxTimeoutError(f"Stream timed out after {timeout}s") from exc
    except httpx.HTTPError as exc:
        raise SandboxError(f"Stream error: {exc}") from exc


# ---------------------------------------------------------------------------
# Async variants
# ---------------------------------------------------------------------------


async def _async_do_request_with_retry(
    method: str,
    url: str,
    *,
    headers: dict[str, str],
    json_body: Any | None = None,
    timeout: float = DEFAULT_TIMEOUT,
    budget: float | None = None,
    client: httpx.AsyncClient | None = None,
    retry_conflict: bool = False,
    max_bytes: int | None = None,
) -> httpx.Response:
    """Async variant of ``_do_request_with_retry``."""
    deadline = None if budget is None else time.monotonic() + budget
    if client is None:
        client = _async_pool.get()
    owned = client is None
    if owned:
        client = httpx.AsyncClient(timeout=timeout)
    assert client is not None

    method_upper = method.upper()
    last_exc: BaseException | None = None

    try:
        max_attempts = _MAX_ATTEMPTS
        for attempt in range(_CONFLICT_MAX_ATTEMPTS):
            attempt_timeout = _attempt_timeout(timeout, deadline)
            try:
                response = await _async_read_within(
                    client,
                    method_upper,
                    url,
                    headers=headers,
                    json_body=json_body,
                    timeout=attempt_timeout,
                    deadline=deadline,
                    max_bytes=max_bytes,
                )
            except httpx.TimeoutException as exc:
                _check_deadline(deadline)
                raise SandboxTimeoutError(
                    f"Request timed out after {attempt_timeout}s"
                ) from exc
            except _RETRY_CONNECTION_EXCEPTIONS as exc:
                last_exc = exc
                if (
                    method_upper not in _IDEMPOTENT_METHODS
                    or attempt >= max_attempts - 1
                ):
                    raise SandboxError(f"Network error: {exc}") from exc
                await asyncio.sleep(_retry_delay(_compute_backoff(attempt), deadline))
                continue
            except httpx.HTTPError as exc:
                raise SandboxError(f"Network error: {exc}") from exc

            # A self-clearing 409 is retried only on an idempotent method, like
            # every other retry here; the flag never overrides that.
            retry_this_conflict = (
                retry_conflict
                and response.status_code == 409
                and method_upper in _IDEMPOTENT_METHODS
            )
            if retry_this_conflict:
                max_attempts = _CONFLICT_MAX_ATTEMPTS

            is_retryable = (
                _should_retry_status(method_upper, response.status_code)
                or retry_this_conflict
            )

            if is_retryable and attempt < max_attempts - 1:
                delay: float
                if response.status_code == 429:
                    retry_after = _parse_retry_after(
                        response.headers.get("Retry-After")
                    )
                    delay = (
                        min(retry_after, _MAX_BACKOFF)
                        if retry_after is not None
                        else _compute_backoff(attempt)
                    )
                else:
                    delay = _compute_backoff(attempt)
                await response.aclose()
                delay = _retry_delay(delay, deadline)
                if delay > 0:
                    await asyncio.sleep(delay)
                continue

            _check_deadline(deadline)
            return response

        if last_exc is not None:
            raise SandboxError(f"Network error: {last_exc}") from last_exc
        raise SandboxError("Request failed after retries")
    finally:
        if owned:
            await client.aclose()


async def async_api_request(
    method: str,
    url: str,
    *,
    headers: dict[str, str],
    json_body: Any | None = None,
    timeout: float = DEFAULT_TIMEOUT,
    budget: float | None = None,
    client: httpx.AsyncClient | None = None,
    retry_conflict: bool = False,
    max_bytes: int | None = None,
) -> Any:
    """Async variant of api_request."""
    merged = _default_headers(headers, content_type="application/json")
    response = await _async_do_request_with_retry(
        method,
        url,
        headers=merged,
        json_body=json_body,
        timeout=timeout,
        budget=budget,
        client=client,
        retry_conflict=retry_conflict,
        max_bytes=max_bytes,
    )

    # A 202 may carry no body either.
    if response.status_code == 204 or (response.is_success and not response.content):
        return None

    if not response.is_success:
        raise map_api_error(response.status_code, _build_error_body(response))

    return response.json()


async def async_upload_bytes(
    url: str,
    *,
    headers: dict[str, str],
    content: bytes,
    timeout: float = DEFAULT_TIMEOUT,
    client: httpx.AsyncClient | None = None,
) -> None:
    """Async variant of upload_bytes. POST — no retries."""
    if client is None:
        client = _async_pool.get()
    owned = client is None
    if owned:
        client = httpx.AsyncClient(timeout=timeout)
    assert client is not None

    merged = _default_headers(headers, content_type="application/octet-stream")
    try:
        response = await client.post(
            url, headers=merged, content=content, timeout=timeout
        )
    except httpx.TimeoutException as exc:
        raise SandboxTimeoutError(f"Upload timed out after {timeout}s") from exc
    except httpx.HTTPError as exc:
        raise SandboxError(f"Upload error: {exc}") from exc
    finally:
        if owned:
            await client.aclose()

    if not response.is_success:
        raise map_api_error(response.status_code, _build_error_body(response))


async def async_download_bytes(
    url: str,
    *,
    headers: dict[str, str],
    timeout: float = DEFAULT_TIMEOUT,
    client: httpx.AsyncClient | None = None,
    max_bytes: int = DEFAULT_MAX_DOWNLOAD_BYTES,
) -> bytes:
    """Async variant of download_bytes. GET — retries on transient failures.

    Streams the response body and enforces a ``max_bytes`` cap, raising
    ``ValidationError`` and dropping the connection as soon as the body exceeds
    it -- so a hostile/unbounded response cannot exhaust memory.
    """
    if client is None:
        client = _async_pool.get()
    owned = client is None
    if owned:
        client = httpx.AsyncClient(timeout=timeout)
    assert client is not None

    merged = _default_headers(headers)
    last_exc: BaseException | None = None

    try:
        for attempt in range(_MAX_ATTEMPTS):
            try:
                async with client.stream(
                    "GET", url, headers=merged, timeout=timeout
                ) as response:
                    if (
                        _should_retry_status("GET", response.status_code)
                        and attempt < _MAX_ATTEMPTS - 1
                    ):
                        delay: float
                        if response.status_code == 429:
                            retry_after = _parse_retry_after(
                                response.headers.get("Retry-After")
                            )
                            delay = (
                                min(retry_after, _MAX_BACKOFF)
                                if retry_after is not None
                                else _compute_backoff(attempt)
                            )
                        else:
                            delay = _compute_backoff(attempt)
                        # Stream closed by the context manager on continue.
                        if delay > 0:
                            await asyncio.sleep(delay)
                        continue

                    if not response.is_success:
                        await response.aread()
                        raise map_api_error(
                            response.status_code, _build_error_body(response)
                        )

                    # Raising inside the `async with` block (cap exceeded) closes
                    # the stream, dropping the connection to the sandbox.
                    return await _aread_capped(response.aiter_bytes(), max_bytes)
            except httpx.TimeoutException as exc:
                raise SandboxTimeoutError(
                    f"Request timed out after {timeout}s"
                ) from exc
            except _RETRY_CONNECTION_EXCEPTIONS as exc:
                last_exc = exc
                if attempt == _MAX_ATTEMPTS - 1:
                    raise SandboxError(f"Network error: {exc}") from exc
                await asyncio.sleep(_compute_backoff(attempt))
                continue
            except httpx.HTTPError as exc:
                raise SandboxError(f"Network error: {exc}") from exc

        if last_exc is not None:
            raise SandboxError(f"Network error: {last_exc}") from last_exc
        raise SandboxError("Request failed after retries")
    finally:
        if owned:
            await client.aclose()


async def async_stream_sse(
    url: str,
    *,
    headers: dict[str, str],
    json_body: Any,
    method: str = "POST",
    timeout: float = 300.0,
    on_event: Callable[[dict[str, Any]], None],
    client: httpx.AsyncClient | None = None,
) -> None:
    """Async variant of stream_sse. Supports both POST (with body) and GET (no body). No retries."""
    if client is None:
        client = _async_pool.get()
    owned = client is None
    if owned:
        client = httpx.AsyncClient(timeout=timeout)
    assert client is not None

    merged = _default_headers(
        headers,
        content_type="application/json" if method == "POST" else None,
    )
    stream_kwargs: dict[str, Any] = {"headers": merged, "timeout": timeout}
    if method == "POST":
        stream_kwargs["json"] = json_body

    try:
        async with client.stream(method, url, **stream_kwargs) as response:
            if not response.is_success:
                await response.aread()
                raise map_api_error(response.status_code, _build_error_body(response))

            async for line in _aiter_sse_lines(response.aiter_text()):
                # SSE spec: `data:` with optional leading space on the value.
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if not data or data == "[DONE]":
                    continue
                try:
                    event = json_module.loads(data)
                    on_event(event)
                except json_module.JSONDecodeError:
                    pass
    except SandboxError:
        raise
    except httpx.TimeoutException as exc:
        raise SandboxTimeoutError(f"Stream timed out after {timeout}s") from exc
    except httpx.HTTPError as exc:
        raise SandboxError(f"Stream error: {exc}") from exc
    finally:
        if owned:
            await client.aclose()
