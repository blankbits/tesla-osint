"""Rate-limit-compliant async CCTV poller with ETag, Expires, dedup, and 429 circuit breaker."""

from __future__ import annotations

import asyncio
import hashlib
import io
import random
import time
from collections import Counter, deque
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from pathlib import Path

import httpx
import numpy as np
from PIL import Image, ImageOps

from tesla_osint.catalog import CameraRecord
from tesla_osint.config import Settings
from tesla_osint.storage import StateStore, upload_batch_if_configured


class CircuitBreakerOpenError(RuntimeError):
    """Raised when the poller trips its 429 / 5xx safety pause."""


class SlidingWindowRateLimiter:
    """Async-safe sliding 300s window + RPS spacer + jitter + 429 circuit breaker."""

    def __init__(
        self,
        *,
        max_requests_per_5min: int = 750,
        max_rps: float = 2.0,
        jitter_ms_min: int = 50,
        jitter_ms_max: int = 150,
        window_seconds: float = 300.0,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], object] = asyncio.sleep,
    ) -> None:
        if max_requests_per_5min < 1:
            raise ValueError("max_requests_per_5min must be >= 1")
        if max_rps <= 0:
            raise ValueError("max_rps must be > 0")
        self.max_requests = max_requests_per_5min
        self.min_interval = 1.0 / max_rps
        self.jitter_ms_min = jitter_ms_min
        self.jitter_ms_max = jitter_ms_max
        self.window_seconds = window_seconds
        self._clock = clock
        self._sleep = sleep
        self._lock = asyncio.Lock()
        self._timestamps: deque[float] = deque()
        self._last_request_at: float | None = None
        self._paused_until: float = 0.0

    @property
    def paused_until(self) -> float:
        return self._paused_until

    def is_paused(self) -> bool:
        return self._clock() < self._paused_until

    def pause_remaining(self) -> float:
        return max(0.0, self._paused_until - self._clock())

    def record_429(self, retry_after_sec: float = 300.0) -> None:
        """Pause all workers for at least retry_after_sec."""
        target = self._clock() + max(1.0, float(retry_after_sec))
        if target > self._paused_until:
            self._paused_until = target

    def window_count(self) -> int:
        now = self._clock()
        cutoff = now - self.window_seconds
        while self._timestamps and self._timestamps[0] <= cutoff:
            self._timestamps.popleft()
        return len(self._timestamps)

    async def acquire(self) -> None:
        """Wait until both the sliding window and RPS spacing allow one request."""
        while True:
            async with self._lock:
                now = self._clock()
                if now < self._paused_until:
                    wait_sec = self._paused_until - now
                else:
                    cutoff = now - self.window_seconds
                    while self._timestamps and self._timestamps[0] <= cutoff:
                        self._timestamps.popleft()

                    wait_window = 0.0
                    if len(self._timestamps) >= self.max_requests:
                        wait_window = (self._timestamps[0] + self.window_seconds) - now

                    wait_rps = 0.0
                    if self._last_request_at is not None:
                        wait_rps = (self._last_request_at + self.min_interval) - now

                    jitter = (
                        random.uniform(self.jitter_ms_min, self.jitter_ms_max) / 1000.0
                        if self.jitter_ms_max > 0
                        else 0.0
                    )
                    wait_sec = max(wait_window, wait_rps)
                    if wait_sec <= 0.0:
                        if jitter > 0.0:
                            # Reserve slot after sleeping jitter so concurrent tasks stay spaced
                            self._last_request_at = now + jitter
                            self._timestamps.append(now + jitter)
                        else:
                            self._last_request_at = now
                            self._timestamps.append(now)
                            return
                    else:
                        jitter = 0.0

            if wait_sec > 0.0:
                await self._sleep(wait_sec)  # type: ignore[misc]
            elif jitter > 0.0:
                await self._sleep(jitter)  # type: ignore[misc]
                return


@dataclass
class _FetchedImage:
    camera: CameraRecord
    data: bytes
    sha256: str
    etag: str | None
    last_modified: str | None
    expires_at: float | None
    captured_at: float


@dataclass
class PollStats:
    total_cameras: int = 0
    requested: int = 0
    saved: int = 0
    skipped_unexpired: int = 0
    skipped_backoff: int = 0
    skipped_min_interval: int = 0
    not_modified: int = 0
    unchanged_hash: int = 0
    placeholders_filtered: int = 0
    invalid_images: int = 0
    errors: int = 0
    rate_limited: int = 0
    circuit_breaker_tripped: bool = False
    resolutions: dict[str, int] = field(default_factory=dict)
    daytime_frames: int = 0
    night_frames: int = 0


def parse_http_date(value: str | None) -> float | None:
    if not value:
        return None
    try:
        dt = parsedate_to_datetime(value)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        return dt.timestamp()
    except (TypeError, ValueError, OverflowError):
        return None


def parse_retry_after(value: str | None, default_sec: float) -> float:
    if not value:
        return default_sec
    value = value.strip()
    try:
        return max(1.0, float(value))
    except ValueError:
        ts = parse_http_date(value)
        if ts is not None:
            return max(1.0, ts - time.time())
        return default_sec


def inspect_jpeg(data: bytes) -> tuple[int, int, float]:
    """Validate JPEG bytes and return (width, height, mean_grayscale_luma)."""
    with Image.open(io.BytesIO(data)) as img:
        img.load()
        img = ImageOps.exif_transpose(img)
        w, h = img.size
        gray = img.convert("L")
        mean_luma = float(np.asarray(gray, dtype=np.float32).mean())
    return w, h, mean_luma


def _frame_rel_path(camera_id: str, captured_at: float, sha256: str) -> Path:
    dt = datetime.fromtimestamp(captured_at, tz=UTC)
    return Path(
        f"{dt.year:04d}",
        f"{dt.month:02d}",
        f"{dt.day:02d}",
        f"{dt.hour:02d}",
        f"cam_{camera_id}_{int(captured_at)}_{sha256[:8]}.jpg",
    )


def _stale_backoff_duration(settings: Settings) -> float:
    """Spread stale/offline camera re-probes across cycles with symmetric jitter."""
    jitter = (
        random.uniform(-settings.stale_backoff_jitter_sec, settings.stale_backoff_jitter_sec)
        if settings.stale_backoff_jitter_sec > 0
        else 0.0
    )
    return max(300.0, float(settings.stale_backoff_sec) + jitter)


async def poll_once(
    cameras: Sequence[CameraRecord],
    settings: Settings,
    store: StateStore,
    *,
    client: httpx.AsyncClient | None = None,
    limiter: SlidingWindowRateLimiter | None = None,
    now_fn: Callable[[], float] = time.time,
    upload_raw: bool | None = None,
) -> PollStats:
    """Execute one polite poll cycle across the given cameras."""
    settings.ensure_dirs()
    should_upload_raw = settings.upload_raw_frames if upload_raw is None else upload_raw
    stats = PollStats(total_cameras=len(cameras))
    if not cameras:
        return stats

    if limiter is None:
        limiter = SlidingWindowRateLimiter(
            max_requests_per_5min=settings.max_requests_per_5min,
            max_rps=settings.max_rps,
            jitter_ms_min=settings.jitter_ms_min,
            jitter_ms_max=settings.jitter_ms_max,
        )

    owns_client = client is None
    if owns_client:
        client = httpx.AsyncClient(
            timeout=settings.request_timeout_sec,
            headers={"User-Agent": settings.user_agent},
            follow_redirects=True,
        )

    assert client is not None
    fetched: list[_FetchedImage] = []
    res_counter: Counter[str] = Counter()
    consecutive_5xx = 0
    stop_event = asyncio.Event()

    async def _fetch_camera(cam: CameraRecord) -> None:
        nonlocal consecutive_5xx
        if stop_event.is_set():
            return

        now = now_fn()
        state = store.get_camera_state(cam.camera_id)

        # Skip cameras currently backed off after repeated placeholder or stale responses
        if state.backoff_until is not None and state.backoff_until > now:
            stats.skipped_backoff += 1
            return

        unexpired_rem = (
            state.expires_at - now
            if (
                settings.respect_expires_header
                and state.expires_at is not None
                and state.expires_at > now
            )
            else 0.0
        )
        min_int_rem = (
            (state.last_poll_at + settings.min_poll_interval_sec) - now
            if (
                settings.min_poll_interval_sec > 0
                and state.last_poll_at is not None
                and (now - state.last_poll_at) < settings.min_poll_interval_sec
            )
            else 0.0
        )
        wait_rem = max(unexpired_rem, min_int_rem)
        if wait_rem > 0.0:
            if wait_rem <= settings.poll_ready_wait_sec and now_fn is time.time:
                await asyncio.sleep(wait_rem)
                if stop_event.is_set():
                    return
                now = now_fn()
            if (
                settings.respect_expires_header
                and state.expires_at is not None
                and state.expires_at > now
            ):
                stats.skipped_unexpired += 1
                return
            if (
                settings.min_poll_interval_sec > 0
                and state.last_poll_at is not None
                and (now - state.last_poll_at) < settings.min_poll_interval_sec
            ):
                stats.skipped_min_interval += 1
                return

        url = cam.screenshot_address or settings.image_url_template.format(camera_id=cam.camera_id)
        req_headers: dict[str, str] = {}
        if state.etag:
            req_headers["If-None-Match"] = state.etag
        if state.last_modified:
            req_headers["If-Modified-Since"] = state.last_modified

        await limiter.acquire()
        if stop_event.is_set():
            return

        stats.requested += 1
        poll_ts = now_fn()
        try:
            resp = await client.get(url, headers=req_headers)
        except httpx.HTTPError:
            stats.errors += 1
            state.last_poll_at = poll_ts
            state.consecutive_errors += 1
            store.upsert_camera_state(state)
            return

        if resp.status_code == 429:
            retry_after = parse_retry_after(
                resp.headers.get("Retry-After"),
                float(settings.circuit_breaker_429_pause_sec),
            )
            limiter.record_429(retry_after)
            stats.rate_limited += 1
            stats.circuit_breaker_tripped = True
            stop_event.set()
            state.last_poll_at = poll_ts
            state.consecutive_errors += 1
            store.upsert_camera_state(state)
            return

        if resp.status_code >= 500:
            stats.errors += 1
            consecutive_5xx += 1
            state.last_poll_at = poll_ts
            state.consecutive_errors += 1
            store.upsert_camera_state(state)
            if consecutive_5xx >= settings.circuit_breaker_5xx_threshold:
                limiter.record_429(float(settings.circuit_breaker_429_pause_sec))
                stats.circuit_breaker_tripped = True
                stop_event.set()
            return

        consecutive_5xx = 0

        if resp.status_code == 304:
            stats.not_modified += 1
            expires_at = parse_http_date(resp.headers.get("Expires"))
            state.last_poll_at = poll_ts
            if expires_at is not None:
                state.expires_at = expires_at
            state.consecutive_errors = 0
            state.consecutive_placeholders = 0
            state.consecutive_unchanged += 1
            if state.consecutive_unchanged >= settings.stale_backoff_threshold:
                state.backoff_until = poll_ts + _stale_backoff_duration(settings)
            else:
                state.backoff_until = None
            store.upsert_camera_state(state)
            return

        if resp.status_code != 200:
            stats.errors += 1
            state.last_poll_at = poll_ts
            state.consecutive_errors += 1
            store.upsert_camera_state(state)
            return

        data = resp.content
        sha = hashlib.sha256(data).hexdigest()
        etag = resp.headers.get("ETag")
        last_mod = resp.headers.get("Last-Modified")
        expires_at = parse_http_date(resp.headers.get("Expires"))

        state.etag = etag or state.etag
        state.last_modified = last_mod or state.last_modified
        state.expires_at = expires_at
        state.last_poll_at = poll_ts
        state.consecutive_errors = 0

        if store.is_known_placeholder(sha):
            stats.placeholders_filtered += 1
            state.consecutive_placeholders += 1
            if state.consecutive_placeholders >= settings.placeholder_backoff_threshold:
                state.backoff_until = poll_ts + float(settings.placeholder_backoff_sec)
            store.register_placeholder(sha, note="known_placeholder_hit")
            store.upsert_camera_state(state)
            return

        state.consecutive_placeholders = 0

        if state.last_sha256 and sha == state.last_sha256:
            stats.unchanged_hash += 1
            state.consecutive_unchanged += 1
            if state.consecutive_unchanged >= settings.stale_backoff_threshold:
                state.backoff_until = poll_ts + _stale_backoff_duration(settings)
            else:
                state.backoff_until = None
            store.upsert_camera_state(state)
            return

        state.consecutive_unchanged = 0
        state.backoff_until = None
        state.last_sha256 = sha
        store.upsert_camera_state(state)
        fetched.append(
            _FetchedImage(
                camera=cam,
                data=data,
                sha256=sha,
                etag=etag,
                last_modified=last_mod,
                expires_at=expires_at,
                captured_at=poll_ts,
            )
        )

    schedule_map = store.get_camera_schedule_map()
    start_now = now_fn()
    active_entries: list[tuple[tuple[int, float, float, int], CameraRecord]] = []
    for idx, cam in enumerate(cameras):
        last_poll_at, expires_at, backoff_until = schedule_map.get(
            cam.camera_id, (None, None, None)
        )
        if backoff_until is not None and backoff_until > start_now:
            stats.skipped_backoff += 1
            continue
        if last_poll_at is None:
            key = (0, 0.0, 0.0, idx)
        else:
            ready_at = max(
                float(expires_at)
                if (settings.respect_expires_header and expires_at is not None)
                else 0.0,
                (float(last_poll_at) + float(settings.min_poll_interval_sec))
                if settings.min_poll_interval_sec > 0
                else 0.0,
            )
            key = (1, ready_at, float(last_poll_at), idx)
        active_entries.append((key, cam))

    active_entries.sort(key=lambda pair: pair[0])
    queue: asyncio.Queue[CameraRecord] = asyncio.Queue()
    for _, cam in active_entries:
        queue.put_nowait(cam)

    async def _worker() -> None:
        while not stop_event.is_set():
            try:
                cam = queue.get_nowait()
            except asyncio.QueueEmpty:
                return
            try:
                await _fetch_camera(cam)
            finally:
                queue.task_done()

    try:
        worker_count = min(settings.max_concurrency, len(active_entries))
        if worker_count > 0:
            await asyncio.gather(*[asyncio.create_task(_worker()) for _ in range(worker_count)])
    finally:
        if owns_client:
            await client.aclose()

    # Cross-camera placeholder auto-detection: identical bytes across >=2 distinct cameras
    sha_to_cams: dict[str, set[str]] = {}
    for item in fetched:
        sha_to_cams.setdefault(item.sha256, set()).add(item.camera.camera_id)

    batch_placeholders = {sha for sha, cam_ids in sha_to_cams.items() if len(cam_ids) >= 2}
    for sha in batch_placeholders:
        store.register_placeholder(
            sha,
            note="auto_cross_camera_duplicate",
            increment=len(sha_to_cams[sha]),
        )

    pending_frames: list[dict[str, object]] = []
    upload_items: list[tuple[str, bytes | Path, str]] = []
    for item in fetched:
        if item.sha256 in batch_placeholders:
            stats.placeholders_filtered += 1
            cam_state = store.get_camera_state(item.camera.camera_id)
            cam_state.consecutive_placeholders += 1
            if cam_state.consecutive_placeholders >= settings.placeholder_backoff_threshold:
                cam_state.backoff_until = item.captured_at + float(settings.placeholder_backoff_sec)
            store.upsert_camera_state(cam_state)
            continue

        try:
            w, h, mean_luma = inspect_jpeg(item.data)
        except Exception:
            stats.invalid_images += 1
            continue

        is_daytime = mean_luma >= settings.daytime_luma_threshold
        rel = _frame_rel_path(item.camera.camera_id, item.captured_at, item.sha256)
        full_path = settings.raw_dir / rel
        full_path.parent.mkdir(parents=True, exist_ok=True)
        full_path.write_bytes(item.data)

        obj_path = f"raw/{rel.as_posix()}"
        if should_upload_raw:
            upload_items.append((obj_path, item.data, "image/jpeg"))
        frame_id = f"{item.camera.camera_id}_{int(item.captured_at)}_{item.sha256[:8]}"
        pending_frames.append(
            {
                "frame_id": frame_id,
                "camera_id": item.camera.camera_id,
                "captured_at": item.captured_at,
                "last_modified": item.last_modified,
                "sha256": item.sha256,
                "width": w,
                "height": h,
                "mean_luma": mean_luma,
                "is_daytime": is_daytime,
                "local_path": str(full_path),
                "obj_path": obj_path,
            }
        )
        res_counter[f"{w}x{h}"] += 1
        if is_daytime:
            stats.daytime_frames += 1
        else:
            stats.night_frames += 1
        stats.saved += 1

    gcs_uris = upload_batch_if_configured(
        settings.gcs_bucket,
        upload_items,
        max_workers=settings.gcs_upload_workers,
    )
    for pf in pending_frames:
        obj_path = str(pf.pop("obj_path"))
        store.insert_frame(**pf, gcs_uri=gcs_uris.get(obj_path))  # type: ignore[arg-type]

    stats.resolutions = dict(res_counter)
    return stats
