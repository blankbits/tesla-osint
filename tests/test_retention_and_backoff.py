"""Tests for placeholder backoff, no-upload-raw mode, 24h retention sweeper, and schema migration."""

from __future__ import annotations

import hashlib
import io
import sqlite3
from collections import namedtuple
from pathlib import Path

import httpx
import pytest
from PIL import Image

from tesla_osint.catalog import CameraRecord
from tesla_osint.config import Settings
from tesla_osint.poller import SlidingWindowRateLimiter, poll_once
from tesla_osint.retention import sweep_raw_retention
from tesla_osint.storage import StateStore

DiskUsage = namedtuple("DiskUsage", ["total", "used", "free"])


def _jpeg_bytes(color: tuple[int, int, int]) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (64, 48), color=color).save(buf, format="JPEG")
    return buf.getvalue()


@pytest.mark.asyncio
async def test_placeholder_backoff_skips_camera_after_threshold(tmp_path: Path) -> None:
    placeholder_jpg = _jpeg_bytes((120, 120, 120))
    live_jpg = _jpeg_bytes((200, 175, 115))
    ph_sha = hashlib.sha256(placeholder_jpg).hexdigest()

    current_time = [1000.0]
    mode = ["placeholder"]

    def handler(request: httpx.Request) -> httpx.Response:
        if mode[0] == "placeholder":
            return httpx.Response(200, content=placeholder_jpg)
        return httpx.Response(200, content=live_jpg)

    settings = Settings(
        data_dir=tmp_path,
        placeholder_backoff_threshold=3,
        placeholder_backoff_sec=3600,
        jitter_ms_min=0,
        jitter_ms_max=0,
    )
    cam = CameraRecord(camera_id="999", location_name="Test Cam")
    limiter = SlidingWindowRateLimiter(
        max_requests_per_5min=100,
        max_rps=100.0,
        jitter_ms_min=0,
        jitter_ms_max=0,
        sleep=lambda _s: _noop_coro(),
    )

    with StateStore(settings.db_path) as store:
        store.register_placeholder(ph_sha, note="seeded_test")
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            for i in range(3):
                current_time[0] = 1000.0 + i * 300.0
                s = await poll_once(
                    [cam],
                    settings,
                    store,
                    client=client,
                    limiter=limiter,
                    now_fn=lambda: current_time[0],
                    upload_raw=False,
                )
                assert s.requested == 1
                assert s.placeholders_filtered == 1

            # 4th poll within backoff window should be skipped with zero HTTP requests
            current_time[0] = 1900.0
            s_skip = await poll_once(
                [cam],
                settings,
                store,
                client=client,
                limiter=limiter,
                now_fn=lambda: current_time[0],
                upload_raw=False,
            )
            assert s_skip.requested == 0
            assert s_skip.skipped_backoff == 1

            # After backoff expires and camera returns live image, state resets cleanly
            mode[0] = "live"
            current_time[0] = 1600.0 + 3601.0
            s_live = await poll_once(
                [cam],
                settings,
                store,
                client=client,
                limiter=limiter,
                now_fn=lambda: current_time[0],
                upload_raw=False,
            )
            assert s_live.requested == 1
            assert s_live.saved == 1
            st = store.get_camera_state("999")
            assert st.consecutive_placeholders == 0
            assert st.backoff_until is None


async def _noop_coro() -> None:
    return None


@pytest.mark.asyncio
async def test_poll_once_no_upload_raw_keeps_local_file(tmp_path: Path, monkeypatch) -> None:
    called = []

    def fake_upload(*args, **kwargs):
        called.append((args, kwargs))
        return {}

    monkeypatch.setattr("tesla_osint.poller.upload_batch_if_configured", fake_upload)
    jpg = _jpeg_bytes((180, 150, 90))
    settings = Settings(
        data_dir=tmp_path,
        gcs_bucket="fake-bucket",
        jitter_ms_min=0,
        jitter_ms_max=0,
    )
    cam = CameraRecord(camera_id="101", location_name="Main")

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda _r: httpx.Response(200, content=jpg))
    ) as client:
        with StateStore(settings.db_path) as store:
            stats = await poll_once(
                [cam],
                settings,
                store,
                client=client,
                upload_raw=False,
            )
            assert stats.saved == 1
            frames = store.get_frames(limit=5)
            assert len(frames) == 1
            assert Path(frames[0]["local_path"]).exists()
            assert frames[0]["gcs_uri"] is None
            assert called == [((("fake-bucket", []),), {"max_workers": settings.gcs_upload_workers})] or (
                called and called[0][0][1] == []
            )


def test_sweep_raw_retention_preserves_24h_and_downsamples_older(tmp_path: Path) -> None:
    settings = Settings(data_dir=tmp_path, gcs_bucket=None)
    settings.ensure_dirs()
    now_ts = 1_800_000_000.0

    with StateStore(settings.db_path) as store:
        # Recent frame (<24h): must stay untouched
        recent_p = settings.raw_dir / "recent.jpg"
        recent_p.write_bytes(b"recent")
        store.insert_frame(
            frame_id="recent_1",
            camera_id="1",
            captured_at=now_ts - 3600.0,
            last_modified=None,
            sha256="aaa",
            width=64,
            height=48,
            mean_luma=120.0,
            is_daytime=True,
            local_path=str(recent_p),
        )

        # Old protected hit (>24h): must be marked archived_hit
        hit_p = settings.raw_dir / "hit.jpg"
        hit_p.write_bytes(b"hit")
        store.insert_frame(
            frame_id="hit_1",
            camera_id="2",
            captured_at=now_ts - 30 * 3600.0,
            last_modified=None,
            sha256="bbb",
            width=64,
            height=48,
            mean_luma=120.0,
            is_daytime=True,
            local_path=str(hit_p),
        )
        store.insert_candidate(
            candidate_id="hit_cand_1",
            frame_id="hit_1",
            camera_id="2",
            bbox=[0, 0, 20, 20],
            crop_width=20,
            crop_height=20,
            yolo_conf=0.9,
            heuristic_score=0.8,
            heuristic_details={},
            crop_path=str(settings.crops_dir / "hit.jpg"),
        )
        store.update_candidate_vlm(
            candidate_id="hit_cand_1",
            verdict="confirmed_cybercab",
            confidence=0.95,
            payload={},
        )

        # 25 old unprotected negative frames (>24h)
        for i in range(25):
            neg_p = settings.raw_dir / "sub" / f"neg_{i}.jpg"
            neg_p.parent.mkdir(parents=True, exist_ok=True)
            neg_p.write_bytes(f"neg_{i}".encode())
            store.insert_frame(
                frame_id=f"neg_{i}",
                camera_id="3",
                captured_at=now_ts - (26 + i * 0.1) * 3600.0,
                last_modified=None,
                sha256=f"negsha_{i}",
                width=64,
                height=48,
                mean_luma=120.0,
                is_daytime=True,
                local_path=str(neg_p),
            )

        summary = sweep_raw_retention(
            settings,
            store,
            retention_hours=24.0,
            downsample_rate=0.2,
            disk_high_water_pct=99.0,
            now_ts=now_ts,
            disk_usage_fn=lambda _p: DiskUsage(total=100, used=50, free=50),
        )
        assert summary["checked"] == 26
        assert summary["archived_hits"] == 1
        assert summary["archived_samples"] + summary["pruned"] == 25
        assert summary["pruned"] > 0
        assert summary["emergency_pruned"] == 0
        assert recent_p.exists()

        # Now trigger emergency disk high-water-mark guard: should prune recent_1 (unprotected)
        calls = [0]

        def fake_usage(_p: Path) -> DiskUsage:
            calls[0] += 1
            if calls[0] == 1:
                return DiskUsage(total=100, used=95, free=5)
            return DiskUsage(total=100, used=40, free=60)

        em_summary = sweep_raw_retention(
            settings,
            store,
            retention_hours=24.0,
            downsample_rate=0.0,
            disk_high_water_pct=85.0,
            now_ts=now_ts,
            disk_usage_fn=fake_usage,
        )
        assert em_summary["emergency_pruned"] == 1
        assert not recent_p.exists()


def test_schema_migration_adds_new_columns_to_legacy_db(tmp_path: Path) -> None:
    db_path = tmp_path / "legacy.db"
    con = sqlite3.connect(str(db_path))
    con.executescript(
        """
        CREATE TABLE camera_state (
            camera_id TEXT PRIMARY KEY,
            etag TEXT,
            last_modified TEXT,
            expires_at REAL,
            last_sha256 TEXT,
            last_poll_at REAL,
            consecutive_errors INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE frames (
            frame_id TEXT PRIMARY KEY,
            camera_id TEXT NOT NULL,
            captured_at REAL NOT NULL,
            last_modified TEXT,
            sha256 TEXT NOT NULL,
            width INTEGER NOT NULL,
            height INTEGER NOT NULL,
            mean_luma REAL NOT NULL,
            is_daytime INTEGER NOT NULL,
            local_path TEXT NOT NULL,
            gcs_uri TEXT,
            vehicle_count INTEGER
        );
        INSERT INTO camera_state (camera_id) VALUES ('123');
        """
    )
    con.commit()
    con.close()

    with StateStore(db_path) as store:
        st = store.get_camera_state("123")
        assert st.consecutive_placeholders == 0
        assert st.backoff_until is None
        store.checkpoint()
        frame_cols = {
            r[1] for r in store._conn.execute("PRAGMA table_info(frames)").fetchall()
        }
        assert "retention_state" in frame_cols


@pytest.mark.asyncio
async def test_min_poll_interval_persists_across_restarts(tmp_path: Path) -> None:
    jpg = _jpeg_bytes((190, 165, 110))
    now = [10_000.0]
    cam = CameraRecord(camera_id="777", location_name="Restart Guard Cam")
    settings = Settings(
        data_dir=tmp_path,
        min_poll_interval_sec=240,
        jitter_ms_min=0,
        jitter_ms_max=0,
    )

    def _make_limiter() -> SlidingWindowRateLimiter:
        return SlidingWindowRateLimiter(
            max_requests_per_5min=100,
            max_rps=100.0,
            jitter_ms_min=0,
            jitter_ms_max=0,
            sleep=lambda _s: _noop_coro(),
        )

    with StateStore(settings.db_path) as store:
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(lambda _r: httpx.Response(200, content=jpg))
        ) as client:
            # Initial poll with no Expires header
            s1 = await poll_once(
                [cam],
                settings,
                store,
                client=client,
                limiter=_make_limiter(),
                now_fn=lambda: now[0],
                upload_raw=False,
            )
            assert s1.requested == 1
            assert s1.skipped_min_interval == 0

            # Simulated VM restart 60s later with brand-new rate limiter: must skip
            now[0] += 60.0
            s2 = await poll_once(
                [cam],
                settings,
                store,
                client=client,
                limiter=_make_limiter(),
                now_fn=lambda: now[0],
                upload_raw=False,
            )
            assert s2.requested == 0
            assert s2.skipped_min_interval == 1

            # After 250s total elapsed (>= 240s): allowed again
            now[0] += 190.0
            s3 = await poll_once(
                [cam],
                settings,
                store,
                client=client,
                limiter=_make_limiter(),
                now_fn=lambda: now[0],
                upload_raw=False,
            )
            assert s3.requested == 1
            assert s3.skipped_min_interval == 0

