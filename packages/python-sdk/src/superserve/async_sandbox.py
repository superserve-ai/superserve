"""Async Sandbox class for the Superserve Python SDK."""

from __future__ import annotations

import asyncio
import builtins
import time
from typing import TYPE_CHECKING, Any, Sequence
from urllib.parse import quote, urlencode

import httpx

from ._config import ResolvedConfig, preview_url, resolve_config
from ._routing_hint import routing_hint_expired
from ._http import (
    async_api_request,
    DeadlineExceeded,
    DEFAULT_PAUSE_TIMEOUT,
    pause_poll_delay,
    PAUSE_FAST_POLL_WINDOW_S,
    using_async_client,
    ACTIVATE_PAUSING_RETRY_S,
    ACTIVATE_PAUSING_WAIT_S,
    DEFAULT_PAUSE_POLL_S,
)
from .commands import AsyncCommands, AsyncCommandsDeps
from .desktop import DESKTOP_STREAM_PORT, AsyncDesktop, AsyncDesktopDeps
from .errors import (
    ConflictError,
    NotFoundError,
    SandboxError,
    SandboxTimeoutError,
    ValidationError,
)
from .async_snapshots import AsyncSnapshot
from .snapshots import (
    DEFAULT_SNAPSHOT_POLL_S,
    DEFAULT_SNAPSHOT_TIMEOUT,
    _snapshot_create_body,
)
from .files import AsyncFiles, AsyncFilesDeps
from .async_volume import AsyncVolume, _get_volume_attachment, _detach_volume_attachment
from .volume import (
    _VolumeHandle,
    _assert_volume_connection,
    _same_volume_sandbox,
    _volume_timeout,
)
from .types import (
    SandboxVolumeMount,
    VolumeAttachment,
    UNSET,
    build_update_body,
    list_query,
    NetworkConfig,
    NetworkLogPage,
    NetworkVerdict,
    PreviewAccess,
    PreviewAccessPolicy,
    PreviewPortList,
    PreviewToken,
    PublishedPreviewPort,
    SandboxInfo,
    SandboxMetrics,
    SandboxSecretBinding,
    SandboxStatus,
    SnapshotInfo,
    SnapshotKind,
    to_network_log_page,
    to_sandbox_info,
    to_snapshot_info,
)

if TYPE_CHECKING:
    from .volume import Volume
    from .snapshots import Snapshot
    from .async_template import AsyncTemplate
    from .template import Template


class AsyncSandbox:
    """Async variant of Sandbox with identical API surface."""

    def __init__(
        self,
        info: SandboxInfo,
        access_token: str,
        config: ResolvedConfig,
        routing_hint: str | None = None,
    ) -> None:
        self.id: str = info.id
        self.name: str = info.name
        self.status: SandboxStatus = info.status
        self.metadata: dict[str, str] = info.metadata
        self.preview_access: PreviewAccess = info.preview_access
        # Secrets bound at construction time; call get_info() to refresh.
        self.secrets: list[SandboxSecretBinding] | None = info.secrets
        self._access_token: str = access_token
        self._routing_hint = routing_hint
        self._route_revision = 0
        self._applied_route_revision = 0
        self._config = config
        self._http_client: httpx.AsyncClient = httpx.AsyncClient(timeout=30.0)
        self._closed = False
        self._refresh_lock = asyncio.Lock()

        self.commands = AsyncCommands(
            AsyncCommandsDeps(
                sandbox_id=self.id,
                sandbox_host=config.sandbox_host,
                get_access_token=lambda: self._access_token,
                get_routing_hint=lambda: self._routing_hint,
                refresh_activate=self._refresh_activate,
                refresh_expired_hint=self._refresh_expired_hint,
            ),
            client=self._http_client,
        )
        self.files = AsyncFiles(
            AsyncFilesDeps(
                sandbox_id=self.id,
                sandbox_host=config.sandbox_host,
                get_access_token=lambda: self._access_token,
                get_routing_hint=lambda: self._routing_hint,
                refresh_activate=self._refresh_activate,
                refresh_expired_hint=self._refresh_expired_hint,
            ),
            client=self._http_client,
        )

        async def _publish_stream_port() -> PreviewAccessPolicy:
            return (await self.publish_preview_port(DESKTOP_STREAM_PORT)).access

        async def _mint_stream_token() -> PreviewToken:
            return await self.get_preview_token(
                DESKTOP_STREAM_PORT, expires_in_seconds=60
            )

        self.desktop = AsyncDesktop(
            AsyncDesktopDeps(
                sandbox_id=self.id,
                sandbox_host=config.sandbox_host,
                get_access_token=lambda: self._access_token,
                get_routing_hint=lambda: self._routing_hint,
                refresh_activate=self._refresh_activate,
                refresh_expired_hint=self._refresh_expired_hint,
                publish_stream_port=_publish_stream_port,
                stream_base_url=lambda: self.get_preview_url(DESKTOP_STREAM_PORT),
                mint_stream_token=_mint_stream_token,
            ),
            client=self._http_client,
        )

    async def _post_and_rotate_token(self, endpoint: str) -> str:
        """Async variant of Sandbox._post_and_rotate_token."""
        self._route_revision += 1
        revision = self._route_revision
        raw = await async_api_request(
            "POST",
            f"{self._config.base_url}/sandboxes/{self.id}/{endpoint}",
            headers={"X-API-Key": self._config.api_key},
            client=self._http_client,
        )
        token = raw.get("access_token") if raw else None
        if not isinstance(token, str) or not token:
            raise SandboxError(
                f"Invalid API response from POST /sandboxes/{self.id}/{endpoint}: "
                "missing access_token"
            )
        if revision > self._applied_route_revision:
            self._applied_route_revision = revision
            self._access_token = token
            self._routing_hint = raw.get("routing_hint")
        return self._access_token

    async def _refresh_activate(self) -> str:
        """Async variant of Sandbox._refresh_activate."""
        revision = self._applied_route_revision
        async with self._refresh_lock:
            if revision != self._applied_route_revision:
                return self._access_token
            return await self._post_and_rotate_token("activate")

    async def _refresh_expired_hint(self) -> str:
        async with self._refresh_lock:
            if routing_hint_expired(lambda: self._routing_hint):
                return await self._post_and_rotate_token("activate")
            return self._access_token

    async def attach_volume(
        self,
        volume: str | Volume | AsyncVolume,
        *,
        mount_path: str,
        read_only: bool | None = None,
        idempotency_key: str | None = None,
        timeout: float = 180.0,
    ) -> VolumeAttachment:
        """Attach an existing volume and wait for the server to confirm its mount."""
        timeout = _volume_timeout(timeout)
        if isinstance(volume, _VolumeHandle):
            _assert_volume_connection(self._config, volume._config)
        resource = (
            volume
            if isinstance(volume, AsyncVolume)
            else await AsyncVolume.connect(
                volume if isinstance(volume, str) else volume.id,
                api_key=self._config.api_key,
                base_url=self._config.base_url,
                timeout=timeout,
            )
        )
        return await resource.attach(
            self,
            mount_path=mount_path,
            read_only=read_only,
            idempotency_key=idempotency_key,
            timeout=timeout,
        )

    async def detach_volume(self, attachment_id: str, *, timeout: float = 30.0) -> None:
        try:
            attachment = await _get_volume_attachment(
                self._config, attachment_id, timeout
            )
            if not _same_volume_sandbox(attachment.sandbox_id, self.id):
                from .errors import ValidationError

                raise ValidationError("Attachment belongs to a different sandbox")
        except NotFoundError:
            return
        await _detach_volume_attachment(self._config, attachment_id, timeout)

    @classmethod
    async def create(
        cls,
        *,
        name: str,
        volumes: Sequence[SandboxVolumeMount] | None = None,
        from_template: "str | Template | AsyncTemplate | None" = None,
        from_snapshot: "str | Snapshot | AsyncSnapshot | None" = None,
        vcpu: int | None = None,
        memory_mib: int | None = None,
        vcpu_max: int | None = None,
        memory_max_mib: int | None = None,
        timeout_seconds: int | None = None,
        idle_timeout_seconds: int | None = None,
        auto_delete_seconds: int | None = None,
        metadata: dict[str, str] | None = None,
        env_vars: dict[str, str] | None = None,
        secrets: dict[str, str] | None = None,
        network: NetworkConfig | None = None,
        preview_access: PreviewAccessPolicy | None = None,
        api_key: str | None = None,
        base_url: str | None = None,
    ) -> AsyncSandbox:
        """Create a new sandbox. Returns once the sandbox is ready.

        ``secrets`` binds team-stored secrets to environment variables as
        ``{ENV_VAR: secret_name}``: the agent sees a proxy token under each env
        var; the in-host daemon swaps it for the real credential at egress.

        ``idle_timeout_seconds`` (60 to 604800) pauses the sandbox after that
        many seconds with no activity: running commands, open terminals and
        command streams, file operations and preview traffic all count as
        activity. Off when omitted.

        ``vcpu`` and ``memory_mib`` choose a fixed size for this sandbox within
        the source's range: ``vcpu`` within the CPU range of the template or the
        snapshot's recorded range (both ends included), ``memory_mib`` within
        the memory range in 2 MiB steps from the minimum. With a snapshot,
        ``memory_mib`` needs one of a sandbox created with a chosen memory size.
        The chosen size is fixed for the sandbox's life. Omit to inherit the
        source's configuration.

        ``vcpu_max`` and ``memory_max_mib`` let the chosen ``vcpu`` or
        ``memory_mib`` grow under load up to that ceiling and shrink back. Each
        requires its size, must be at least it and within the same source
        range (memory in 2 MiB steps). Omit to keep the size fixed.
        """
        config = resolve_config(api_key=api_key, base_url=base_url)

        if volumes is not None and len(volumes) > 128:
            raise ValidationError("A new sandbox supports at most 128 volume mounts")
        volume_mounts = tuple(mount.copy() for mount in volumes or [])
        volume_paths: set[str] = set()
        for mount in volume_mounts:
            if mount["mount_path"] in volume_paths:
                raise ValidationError("Volume mount paths must be distinct")
            volume_paths.add(mount["mount_path"])
            if isinstance(mount["volume"], _VolumeHandle):
                _assert_volume_connection(mount["volume"]._config, config)
        body: dict[str, Any] = {"name": name}
        if from_template is not None:
            if isinstance(from_template, str):
                body["from_template"] = from_template
            else:
                # Template / AsyncTemplate instance — extract name (fallback to id)
                body["from_template"] = (
                    getattr(from_template, "name", None) or from_template.id
                )
        if from_snapshot is not None:
            body["from_snapshot"] = (
                from_snapshot if isinstance(from_snapshot, str) else from_snapshot.id
            )
        if vcpu is not None:
            body["vcpu"] = vcpu
        if memory_mib is not None:
            body["memory_mib"] = memory_mib
        if vcpu_max is not None:
            body["vcpu_max"] = vcpu_max
        if memory_max_mib is not None:
            body["memory_max_mib"] = memory_max_mib
        if timeout_seconds is not None:
            body["timeout_seconds"] = timeout_seconds
        if idle_timeout_seconds is not None:
            body["idle_timeout_seconds"] = idle_timeout_seconds
        if auto_delete_seconds is not None:
            body["auto_delete_seconds"] = auto_delete_seconds
        if metadata is not None:
            body["metadata"] = metadata
        if env_vars is not None:
            body["env_vars"] = env_vars
        if secrets is not None:
            body["secrets"] = secrets
        if network:
            body["network"] = {
                "allow_out": network.allow_out,
                "deny_out": network.deny_out,
            }
        if preview_access is not None:
            body["preview_access"] = preview_access

        raw = await async_api_request(
            "POST",
            f"{config.base_url}/sandboxes",
            headers={"X-API-Key": config.api_key},
            json_body=body,
        )
        token = raw.get("access_token") if raw else None
        if not token:
            raise SandboxError(
                "Invalid API response from POST /sandboxes: missing access_token"
            )
        sandbox = cls(to_sandbox_info(raw), token, config, raw.get("routing_hint"))
        try:
            for mount in volume_mounts:
                await sandbox.attach_volume(
                    mount["volume"],
                    mount_path=mount["mount_path"],
                    read_only=mount.get("read_only"),
                    idempotency_key=mount.get("idempotency_key"),
                    timeout=mount.get("timeout", 180.0),
                )
        except BaseException as error:

            async def cleanup_created_sandbox() -> None:
                try:
                    await async_api_request(
                        "DELETE",
                        f"{config.base_url}/sandboxes/{sandbox.id}",
                        headers={"X-API-Key": config.api_key},
                        timeout=30.0,
                        budget=30.0,
                        retry_conflict=True,
                        client=sandbox._http_client,
                    )
                except NotFoundError:
                    pass
                finally:
                    await sandbox._close_http_client()

            cleanup = asyncio.create_task(cleanup_created_sandbox())
            deferred_cancel: asyncio.CancelledError | None = None
            # Shield leaves the child running when its caller is cancelled.
            # Drain its bounded DELETE and close before propagating cancellation.
            while not cleanup.done():
                try:
                    await asyncio.shield(cleanup)
                except asyncio.CancelledError as cancelled:
                    deferred_cancel = cancelled
                except Exception:
                    break
            try:
                cleanup.result()
            except (Exception, asyncio.CancelledError):
                raise SandboxError(
                    f"Volume attachment failed and newly created sandbox {sandbox.id} could not be deleted",
                    code="volume_cleanup_failed",
                ) from error
            if deferred_cancel is not None:
                raise deferred_cancel
            raise
        return sandbox

    @classmethod
    async def connect(
        cls,
        sandbox_id: str,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
    ) -> AsyncSandbox:
        """Connect to an existing sandbox by ID.

        Calls ``POST /activate`` so the returned instance is guaranteed to
        be active (paused sandboxes are auto-resumed) with a fresh access
        token.
        """
        config = resolve_config(api_key=api_key, base_url=base_url)
        # A pause still finishing is waited out by the server; past its own
        # wait it answers sandbox_pausing, and the pause lands shortly after.
        # No retry starts without a second of the window left, so connect never
        # runs much past it.
        deadline = time.monotonic() + ACTIVATE_PAUSING_WAIT_S
        while True:
            try:
                raw = await async_api_request(
                    "POST",
                    f"{config.base_url}/sandboxes/{sandbox_id}/activate",
                    headers={"X-API-Key": config.api_key},
                )
                break
            except ConflictError as exc:
                if (
                    exc.code != "sandbox_pausing"
                    or deadline - time.monotonic() <= ACTIVATE_PAUSING_RETRY_S
                ):
                    raise
                await asyncio.sleep(ACTIVATE_PAUSING_RETRY_S)
        token = raw.get("access_token") if raw else None
        if not token:
            raise SandboxError(
                f"Invalid API response from POST /sandboxes/{sandbox_id}/activate: "
                "missing access_token"
            )
        return cls(to_sandbox_info(raw), token, config, raw.get("routing_hint"))

    @classmethod
    async def list(
        cls,
        *,
        metadata: dict[str, str] | None = None,
        status: str | Sequence[str] | None = None,
        limit: int | None = None,
        offset: int | None = None,
        api_key: str | None = None,
        base_url: str | None = None,
    ) -> builtins.list[SandboxInfo]:
        """List sandboxes belonging to the authenticated team.

        Optional filters: ``metadata`` (AND semantics), ``status`` (one status
        or a nonempty list matching any selected status), and
        ``limit``/``offset`` paging. Without ``limit`` the full list is
        returned.

        ``deleted`` is not a listable status: a listing only covers the
        sandboxes the team still has, so asking for it is refused rather than
        answered with an empty page. To learn which of a set of ids are gone,
        post them to ``/sandboxes/lookup``.
        """
        config = resolve_config(api_key=api_key, base_url=base_url)
        url = f"{config.base_url}/sandboxes"
        query = list_query(metadata, status, limit, offset)
        if query:
            url += f"?{query}"

        raw = await async_api_request("GET", url, headers={"X-API-Key": config.api_key})
        return [to_sandbox_info(item) for item in raw]

    @classmethod
    async def get_metrics_by_id(
        cls,
        sandbox_id: str,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
    ) -> SandboxMetrics:
        """Read cached measurements by ID without activating or resuming the VM."""
        config = resolve_config(api_key=api_key, base_url=base_url)
        raw = await async_api_request(
            "GET",
            f"{config.base_url}/sandboxes/{sandbox_id}/metrics",
            headers={"X-API-Key": config.api_key},
        )
        return SandboxMetrics.model_validate(raw)

    @classmethod
    async def kill_by_id(
        cls,
        sandbox_id: str,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
    ) -> None:
        """Delete a sandbox by ID. Idempotent."""
        config = resolve_config(api_key=api_key, base_url=base_url)
        try:
            await async_api_request(
                "DELETE",
                f"{config.base_url}/sandboxes/{sandbox_id}",
                headers={"X-API-Key": config.api_key},
                retry_conflict=True,
            )
        except NotFoundError:
            pass  # Already deleted

    @classmethod
    async def update_by_id(
        cls,
        sandbox_id: str,
        *,
        metadata: dict[str, str] | None = None,
        network: NetworkConfig | None = None,
        auto_delete_seconds: int | None = UNSET,
        timeout_seconds: int | None = UNSET,
        idle_timeout_seconds: int | None = UNSET,
        preview_access: PreviewAccessPolicy | None = None,
        api_key: str | None = None,
        base_url: str | None = None,
    ) -> None:
        """Update a sandbox by ID without holding a live instance.

        Unlike ``connect(id).update(...)`` this does not activate the sandbox —
        a paused sandbox stays paused. Pass ``None`` for ``auto_delete_seconds``,
        ``timeout_seconds`` or ``idle_timeout_seconds`` to clear them; omit to
        leave unchanged.
        """
        config = resolve_config(api_key=api_key, base_url=base_url)
        await async_api_request(
            "PATCH",
            f"{config.base_url}/sandboxes/{sandbox_id}",
            headers={"X-API-Key": config.api_key},
            json_body=build_update_body(
                metadata=metadata,
                network=network,
                auto_delete_seconds=auto_delete_seconds,
                timeout_seconds=timeout_seconds,
                idle_timeout_seconds=idle_timeout_seconds,
                preview_access=preview_access,
            ),
        )

    # Methods on sandbox

    async def _close_http_client(self) -> None:
        if not self._closed:
            self._closed = True
            try:
                await self._http_client.aclose()
            except Exception:
                pass

    def _require_not_deleted(self) -> None:
        """Reject calls on a deleted handle without requiring an active VM."""
        if self._closed:
            raise SandboxError(
                f"Sandbox {self.id!r} has been deleted; create or connect to a new one."
            )

    async def get_metrics(self) -> SandboxMetrics:
        """Read cached observations, including last-known data for inactive VMs."""
        self._require_not_deleted()
        raw = await async_api_request(
            "GET",
            f"{self._config.base_url}/sandboxes/{self.id}/metrics",
            headers={"X-API-Key": self._config.api_key},
            client=self._http_client,
        )
        return SandboxMetrics.model_validate(raw)

    async def get_info(self) -> SandboxInfo:
        """Refresh this sandbox's info from the API."""
        self._require_not_deleted()
        raw = await async_api_request(
            "GET",
            f"{self._config.base_url}/sandboxes/{self.id}",
            headers={"X-API-Key": self._config.api_key},
            client=self._http_client,
        )
        return to_sandbox_info(raw)

    async def snapshot(
        self,
        *,
        name: str | None = None,
        kind: SnapshotKind = "mem+fs",
        idempotency_key: str | None = None,
        wait: bool = True,
        timeout: float = DEFAULT_SNAPSHOT_TIMEOUT,
        poll_interval_s: float = DEFAULT_SNAPSHOT_POLL_S,
    ) -> AsyncSnapshot:
        """Take a snapshot of this sandbox's memory and disk, kept until deleted.

        A running sandbox is paused for the capture and resumed after. Create
        sandboxes from it with ``AsyncSandbox.create(from_snapshot=...)``; they continue
        with the processes that were running. ``timeout`` covers capture and
        wait together.
        """
        self._require_not_deleted()
        started = time.monotonic()
        raw = await async_api_request(
            "POST",
            f"{self._config.base_url}/sandboxes/{self.id}/snapshot",
            headers={"X-API-Key": self._config.api_key},
            json_body=_snapshot_create_body(kind, name, idempotency_key),
            timeout=timeout,
            budget=timeout,
            client=self._http_client,
        )
        snapshot = AsyncSnapshot(to_snapshot_info(raw), self._config)
        if not wait:
            return snapshot
        # A 202 answer is still creating; the platform settles it shortly.
        with using_async_client(self._http_client):
            return await snapshot.wait_until_ready(
                timeout=max(timeout - (time.monotonic() - started), 0.0),
                poll_interval_s=poll_interval_s,
            )

    async def snapshots(
        self, *, limit: int | None = None, offset: int | None = None
    ) -> builtins.list[SnapshotInfo]:
        """This sandbox's snapshots, newest first."""
        with using_async_client(self._http_client):
            return await AsyncSnapshot.list(
                self.id,
                limit=limit,
                offset=offset,
                api_key=self._config.api_key,
                base_url=self._config.base_url,
            )

    def get_preview_url(self, port: int) -> str:
        """Build the preview URL for a port running inside this sandbox.

        This is pure string construction. Under strict public/private policies,
        publish the port first; private URLs also need a header token or a
        signed URL from :meth:`get_signed_preview_url`.

        Raises:
            ValidationError: if ``port`` is not an integer in [1024, 65535].
        """
        return preview_url(self.id, self._config.sandbox_host, port)

    async def list_preview_ports(self) -> PreviewPortList:
        """Return the sandbox default and each published port's access mode."""
        self._require_not_deleted()
        raw = await async_api_request(
            "GET",
            f"{self._config.base_url}/sandboxes/{self.id}/preview-ports",
            headers={"X-API-Key": self._config.api_key},
            client=self._http_client,
        )
        return PreviewPortList(
            preview_access=PreviewAccess(raw.get("preview_access", "legacy_public")),
            ports=[PublishedPreviewPort(**p) for p in raw.get("ports", [])],
        )

    async def publish_preview_port(
        self, port: int, *, access: PreviewAccessPolicy | None = None
    ) -> PublishedPreviewPort:
        """Publish a port, optionally overriding its public/private access mode.

        Omitting ``access`` uses the sandbox default for a new port and preserves
        the current mode when the port is already published.
        """
        self._require_not_deleted()
        self.get_preview_url(port)
        body: dict[str, object] = {"port": port}
        if access is not None:
            body["access"] = access
        raw = await async_api_request(
            "POST",
            f"{self._config.base_url}/sandboxes/{self.id}/preview-ports",
            headers={"X-API-Key": self._config.api_key},
            json_body=body,
            client=self._http_client,
        )
        return PublishedPreviewPort(**raw)

    async def unpublish_preview_port(self, port: int) -> None:
        """Unpublish a port and revoke its outstanding tokens."""
        self._require_not_deleted()
        self.get_preview_url(port)
        await async_api_request(
            "DELETE",
            f"{self._config.base_url}/sandboxes/{self.id}/preview-ports/{port}",
            headers={"X-API-Key": self._config.api_key},
            client=self._http_client,
        )

    async def get_preview_token(
        self, port: int, *, expires_in_seconds: int | None = None
    ) -> PreviewToken:
        """Mint a header/query credential for an already-published port."""
        self._require_not_deleted()
        self.get_preview_url(port)
        body = (
            {}
            if expires_in_seconds is None
            else {"expires_in_seconds": expires_in_seconds}
        )
        raw = await async_api_request(
            "POST",
            f"{self._config.base_url}/sandboxes/{self.id}/preview-ports/{port}/token",
            headers={"X-API-Key": self._config.api_key},
            json_body=body,
            client=self._http_client,
        )
        return PreviewToken(**raw)

    async def get_signed_preview_url(
        self, port: int, *, expires_in_seconds: int = 60
    ) -> str:
        """Return a browser URL that bootstraps a secure preview cookie."""
        credential = await self.get_preview_token(
            port, expires_in_seconds=expires_in_seconds
        )
        return f"{self.get_preview_url(port)}?{urlencode({credential.query_param: credential.token})}"

    async def rotate_preview_token(self, port: int) -> PreviewToken:
        """Rotate this port's token generation and return a fresh token."""
        self._require_not_deleted()
        self.get_preview_url(port)
        raw = await async_api_request(
            "POST",
            f"{self._config.base_url}/sandboxes/{self.id}/preview-ports/{port}/token/rotate",
            headers={"X-API-Key": self._config.api_key},
            client=self._http_client,
        )
        return PreviewToken(**raw)

    async def pause(
        self,
        *,
        wait: bool = False,
        timeout: float = DEFAULT_PAUSE_TIMEOUT,
        poll_interval_s: float | None = None,
    ) -> None:
        """Pause this sandbox. The sandbox transitions to ``paused``.

        Returns once the pause is accepted; with ``wait=True`` it returns once
        the sandbox is ``paused``.
        """
        self._require_not_deleted()
        deadline = time.monotonic() + timeout
        # A waited pause is one request the server holds until the pause
        # lands; an unwaited one asks for the acceptance alone.
        headers = {"X-API-Key": self._config.api_key}
        if not wait:
            headers["Prefer"] = "respond-async"
        try:
            raw = await async_api_request(
                "POST",
                f"{self._config.base_url}/sandboxes/{self.id}/pause",
                headers=headers,
                budget=timeout if wait else None,
                client=self._http_client,
            )
        except DeadlineExceeded as exc:
            raise self._still_pausing(timeout) from exc
        except SandboxTimeoutError:
            # Without waiting there is no way to tell whether the pause was
            # accepted; only a waiting call follows it through the status.
            if not wait:
                raise
            raw = {"status": "pausing"}
        # A 204 means the pause completed. Only one the server stopped waiting
        # for is followed through the status, at the slow cadence: it has
        # already run long.
        if wait and isinstance(raw, dict) and raw.get("status") == "pausing":
            await self._wait_until_paused(
                deadline,
                timeout,
                DEFAULT_PAUSE_POLL_S if poll_interval_s is None else poll_interval_s,
            )

    async def _wait_until_paused(
        self, deadline: float, timeout: float, poll_interval_s: float | None
    ) -> None:
        """Poll until the sandbox is ``paused``. A sandbox deleted meanwhile
        (delete on pause) counts as done; ``failed`` raises."""
        headers = {"X-API-Key": self._config.api_key}
        started = time.monotonic()
        first = True
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise self._still_pausing(timeout)
            # Most pauses finish within a second or two: check at once, then
            # closely for a short while, then at the caller's interval.
            if not first:
                await asyncio.sleep(
                    min(
                        pause_poll_delay(time.monotonic() - started, poll_interval_s),
                        remaining,
                    )
                )
            first = False
            try:
                raw = await async_api_request(
                    "GET",
                    f"{self._config.base_url}/sandboxes/{self.id}",
                    headers=headers,
                    budget=deadline - time.monotonic(),
                    client=self._http_client,
                )
            except DeadlineExceeded as exc:
                raise self._still_pausing(timeout) from exc
            except NotFoundError:
                return
            except SandboxTimeoutError:
                # One slow poll; the deadline decides whether to keep going.
                continue
            status = to_sandbox_info(raw).status
            if status in (SandboxStatus.PAUSED, SandboxStatus.DELETED):
                return
            # A request that timed out may be accepted only after this first
            # look; 'active' this early is not yet an answer.
            if (
                status == SandboxStatus.ACTIVE
                and time.monotonic() - started < PAUSE_FAST_POLL_WINDOW_S
            ):
                continue
            if status != SandboxStatus.PAUSING:
                raise SandboxError(
                    f"Sandbox {self.id} did not pause: status is {SandboxStatus(status).value}"
                )

    def _still_pausing(self, timeout: float) -> SandboxTimeoutError:
        return SandboxTimeoutError(
            f"Sandbox {self.id} is still pausing after {timeout}s; it will finish in the background"
        )

    async def resume(
        self,
        *,
        timeout: float = DEFAULT_PAUSE_TIMEOUT,
        poll_interval_s: float | None = None,
    ) -> None:
        """Resume a paused sandbox.

        A pause still in progress is waited out first. The access token is
        rotated; ``sandbox.commands`` and ``sandbox.files`` pick up the fresh
        token transparently.
        """
        self._require_not_deleted()
        try:
            await self._post_and_rotate_token("resume")
        except ConflictError:
            # A pause that finished between the two requests reads as paused here.
            status = (await self.get_info()).status
            if status not in (SandboxStatus.PAUSING, SandboxStatus.PAUSED):
                raise
            if status == SandboxStatus.PAUSING:
                await self._wait_until_paused(
                    time.monotonic() + timeout, timeout, poll_interval_s
                )
            await self._post_and_rotate_token("resume")

    async def kill(self) -> None:
        """Delete this sandbox and all its resources. Idempotent."""
        if self._closed:
            return
        try:
            await async_api_request(
                "DELETE",
                f"{self._config.base_url}/sandboxes/{self.id}",
                headers={"X-API-Key": self._config.api_key},
                client=self._http_client,
                retry_conflict=True,
            )
        except NotFoundError:
            pass  # Already deleted
        finally:
            await self._close_http_client()

    async def update(
        self,
        *,
        metadata: dict[str, str] | None = None,
        network: NetworkConfig | None = None,
        auto_delete_seconds: int | None = UNSET,
        timeout_seconds: int | None = UNSET,
        idle_timeout_seconds: int | None = UNSET,
        preview_access: PreviewAccessPolicy | None = None,
    ) -> None:
        """Partially update this sandbox.

        ``auto_delete_seconds`` sets the auto-delete window (counting from now
        when the sandbox is already paused); pass ``None`` to disable
        auto-delete. ``timeout_seconds`` sets the auto-pause timeout; pass
        ``None`` to disable auto-pause. ``idle_timeout_seconds`` pauses the
        sandbox after that many seconds with no activity; pass ``None`` to turn
        it off. Omit any of them to leave it unchanged.
        """
        self._require_not_deleted()
        body = build_update_body(
            metadata=metadata,
            network=network,
            auto_delete_seconds=auto_delete_seconds,
            timeout_seconds=timeout_seconds,
            idle_timeout_seconds=idle_timeout_seconds,
            preview_access=preview_access,
        )

        await async_api_request(
            "PATCH",
            f"{self._config.base_url}/sandboxes/{self.id}",
            headers={"X-API-Key": self._config.api_key},
            json_body=body,
            client=self._http_client,
        )

    async def get_network_log(
        self,
        *,
        limit: int | None = None,
        before: str | None = None,
        since: str | None = None,
        verdict: "NetworkVerdict | str | None" = None,
    ) -> NetworkLogPage:
        """The sandbox's network log: every outbound connection it made, newest
        first. ``connection`` rows are raw egress (host, bytes, allow/deny
        verdict); ``request`` rows are credential-injected requests (method,
        path, status, secret used).

        Filter by time window (``since``/``before``) and ``verdict``. Paginate
        by passing the returned ``next_cursor`` as ``before`` while ``has_more``.
        """
        params: dict[str, Any] = {}
        if limit is not None:
            params["limit"] = limit
        if before is not None:
            params["before"] = before
        if since is not None:
            params["since"] = since
        if verdict is not None:
            params["verdict"] = (
                verdict.value if isinstance(verdict, NetworkVerdict) else verdict
            )
        url = f"{self._config.base_url}/sandboxes/{self.id}/network"
        if params:
            url += "?" + urlencode(params)
        raw = await async_api_request(
            "GET",
            url,
            headers={"X-API-Key": self._config.api_key},
            client=self._http_client,
        )
        return to_network_log_page(raw)

    async def attach_secret(self, env_key: str, secret_name: str) -> None:
        """Bind a team secret to this sandbox under an environment variable.

        The sandbox sees a stand-in token; the real credential is swapped in for
        outbound requests to the secret's allowed hosts. Takes effect for
        processes started after this call; a paused sandbox applies it on resume.
        """
        self._require_not_deleted()
        await async_api_request(
            "POST",
            f"{self._config.base_url}/sandboxes/{self.id}/secrets",
            headers={"X-API-Key": self._config.api_key},
            json_body={"env_key": env_key, "secret_name": secret_name},
            client=self._http_client,
        )

    async def detach_secret(self, env_key: str) -> None:
        """Remove a secret binding from this sandbox by its env-var key.

        The stand-in token is revoked, so requests using it are refused — within
        about a minute for a process already running. A paused sandbox applies
        the change on resume.
        """
        self._require_not_deleted()
        await async_api_request(
            "DELETE",
            f"{self._config.base_url}/sandboxes/{self.id}/secrets/{quote(env_key, safe='')}",
            headers={"X-API-Key": self._config.api_key},
            client=self._http_client,
        )

    def __repr__(self) -> str:
        return (
            f"AsyncSandbox(id={self.id!r}, name={self.name!r}, "
            f"status={self.status.value!r})"
        )
