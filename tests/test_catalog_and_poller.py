"""Tests for Socrata catalog sync, geofencing, ETag/304, Expires skip, and placeholder detection."""

from __future__ import annotations

import io
from datetime import UTC, datetime, timedelta
from email.utils import format_datetime
from pathlib import Path

import httpx
import pytest
import respx
from PIL import Image

from tesla_osint.catalog import CameraRecord, fetch_catalog, filter_cameras
from tesla_osint.config import Settings
from tesla_osint.poller import SlidingWindowRateLimiter, poll_once
from tesla_osint.storage import StateStore


def _make_jpeg_bytes(color: tuple[int, int, int], size: tuple[int, int] = (64, 48)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, color=color).save(buf, format="JPEG", quality=90)
    return buf.getvalue()


@respx.mock
async def test_fetch_catalog_and_geofence_filter(tmp_path: Path) -> None:
    settings = Settings(data_dir=tmp_path)
    respx.get(settings.catalog_url).mock(
        return_value=httpx.Response(
            200,
            json=[
                {
                    "camera_id": "10",
                    "location_name": "CONGRESS AVE / 6TH ST",
                    "camera_status": "TURNED_ON",
                    "signal_eng_area": "CENTRAL",
                    "location": {"type": "Point", "coordinates": [-97.743, 30.268]},
                },
                {
                    "camera_id": "20",
                    "location_name": "FAR NORTH",
                    "camera_status": "TURNED_ON",
                    "signal_eng_area": "NORTH",
                    "location": {"type": "Point", "coordinates": [-97.750, 30.480]},
                },
            ],
        )
    )

    cams = await fetch_catalog(settings, status="TURNED_ON")
    assert len(cams) == 2

    downtown = filter_cameras(cams, geofence="downtown_core")
    assert [c.camera_id for c in downtown] == ["10"]

    metro_limited = filter_cameras(cams, geofence="austin_metro", limit=1)
    assert [c.camera_id for c in metro_limited] == ["10"]


@respx.mock
async def test_poller_etag_expires_and_placeholder_detection(tmp_path: Path) -> None:
    settings = Settings(
        data_dir=tmp_path,
        max_requests_per_5min=100,
        max_rps=3.0,
        jitter_ms_min=0,
        jitter_ms_max=0,
        max_concurrency=2,
        min_poll_interval_sec=0,
    )
    cams = [
        CameraRecord(
            camera_id="1",
            camera_status="TURNED_ON",
            screenshot_address="https://cctv.austinmobility.io/image/1.jpg",
        ),
        CameraRecord(
            camera_id="2",
            camera_status="TURNED_ON",
            screenshot_address="https://cctv.austinmobility.io/image/2.jpg",
        ),
        CameraRecord(
            camera_id="3",
            camera_status="TURNED_ON",
            screenshot_address="https://cctv.austinmobility.io/image/3.jpg",
        ),
    ]

    unique_jpg = _make_jpeg_bytes((190, 165, 110))
    placeholder_jpg = _make_jpeg_bytes((30, 30, 30))
    now_dt = datetime(2026, 12, 23, 18, 0, 0, tzinfo=UTC)
    future_expires = format_datetime(now_dt + timedelta(minutes=5), usegmt=True)
    past_expires = format_datetime(now_dt - timedelta(minutes=1), usegmt=True)

    respx.get("https://cctv.austinmobility.io/image/1.jpg").mock(
        return_value=httpx.Response(
            200,
            content=unique_jpg,
            headers={"ETag": '"etag-1"', "Expires": future_expires},
        )
    )
    respx.get("https://cctv.austinmobility.io/image/2.jpg").mock(
        return_value=httpx.Response(200, content=placeholder_jpg, headers={"Expires": past_expires})
    )
    respx.get("https://cctv.austinmobility.io/image/3.jpg").mock(
        return_value=httpx.Response(200, content=placeholder_jpg, headers={"Expires": past_expires})
    )

    limiter = SlidingWindowRateLimiter(
        max_requests_per_5min=100,
        max_rps=1000.0,
        jitter_ms_min=0,
        jitter_ms_max=0,
    )

    with StateStore(settings.db_path) as store:
        stats1 = await poll_once(
            cams,
            settings,
            store,
            limiter=limiter,
            now_fn=lambda: now_dt.timestamp(),
        )
        assert stats1.saved == 1
        assert stats1.placeholders_filtered == 2
        assert store.count_placeholders() == 1
        assert stats1.resolutions == {"64x48": 1}

        # Second cycle right away: cam 1 skipped via Expires; cams 2 & 3 return 304/placeholder
        respx.get("https://cctv.austinmobility.io/image/1.jpg").mock(
            return_value=httpx.Response(304)
        )
        stats2 = await poll_once(
            cams,
            settings,
            store,
            limiter=limiter,
            now_fn=lambda: now_dt.timestamp(),
        )
        assert stats2.skipped_unexpired == 1
        assert stats2.placeholders_filtered == 2
        assert stats2.saved == 0

        # After Expires passes, cam 1 sends If-None-Match and receives 304
        route_1 = respx.get("https://cctv.austinmobility.io/image/1.jpg").mock(
            return_value=httpx.Response(304)
        )
        stats3 = await poll_once(
            [cams[0]],
            settings,
            store,
            limiter=limiter,
            now_fn=lambda: (now_dt + timedelta(minutes=6)).timestamp(),
        )
        assert stats3.not_modified == 1
        assert route_1.calls.last.request.headers.get("If-None-Match") == '"etag-1"'


@respx.mock
async def test_poller_trips_circuit_breaker_on_429(tmp_path: Path) -> None:
    settings = Settings(data_dir=tmp_path, max_concurrency=1)
    cams = [
        CameraRecord(
            camera_id="1",
            camera_status="TURNED_ON",
            screenshot_address="https://cctv.austinmobility.io/image/1.jpg",
        ),
        CameraRecord(
            camera_id="2",
            camera_status="TURNED_ON",
            screenshot_address="https://cctv.austinmobility.io/image/2.jpg",
        ),
    ]
    respx.get("https://cctv.austinmobility.io/image/1.jpg").mock(
        return_value=httpx.Response(429, headers={"Retry-After": "120"})
    )
    respx.get("https://cctv.austinmobility.io/image/2.jpg").mock(
        return_value=httpx.Response(200, content=_make_jpeg_bytes((100, 100, 100)))
    )
    limiter = SlidingWindowRateLimiter(
        max_requests_per_5min=100,
        max_rps=1000.0,
        jitter_ms_min=0,
        jitter_ms_max=0,
    )
    with StateStore(settings.db_path) as store:
        stats = await poll_once(cams, settings, store, limiter=limiter)
    assert stats.rate_limited == 1
    assert stats.circuit_breaker_tripped is True
    assert stats.saved == 0
    assert pytest.approx(limiter.pause_remaining(), abs=5.0) == 120.0


def test_gcs_file_helpers_noop_without_bucket(tmp_path: Path) -> None:
    from tesla_osint.storage import (
        download_batch_if_configured,
        download_file_if_configured,
        upload_batch_if_configured,
        upload_file_if_configured,
    )

    sample = tmp_path / "state.db"
    assert download_file_if_configured(None, "state/state.db", sample) is False
    assert download_batch_if_configured(None, [("state/state.db", sample)]) == {}
    assert upload_file_if_configured(None, "state/state.db", sample) is None
    sample.write_bytes(b"ok")
    assert upload_file_if_configured(None, "state/state.db", sample) is None
    assert upload_batch_if_configured(None, [("state/state.db", sample, "application/octet-stream")]) == {}
