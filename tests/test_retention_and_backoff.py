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


@pytest.mark.asyncio
async def test_poll_once_oldest_first_and_stale_304_backoff(tmp_path: Path) -> None:
    requested_order: list[str] = []
    mode = {"cam_a": 304, "cam_b": 200}
    jpg_live = _jpeg_bytes((200, 170, 95))

    def handler(request: httpx.Request) -> httpx.Response:
        cam_id = "cam_a" if "cam_a" in str(request.url) else "cam_b"
        requested_order.append(cam_id)
        if mode[cam_id] == 304:
            return httpx.Response(304)
        return httpx.Response(200, content=jpg_live)

    now = [10_000.0]
    settings = Settings(
        data_dir=tmp_path,
        stale_backoff_threshold=3,
        stale_backoff_sec=3600,
        min_poll_interval_sec=0,
        max_concurrency=1,
        jitter_ms_min=0,
        jitter_ms_max=0,
    )
    cam_a = CameraRecord(camera_id="cam_a", location_name="A")
    cam_b = CameraRecord(camera_id="cam_b", location_name="B")
    limiter = SlidingWindowRateLimiter(
        max_requests_per_5min=100,
        max_rps=100.0,
        jitter_ms_min=0,
        jitter_ms_max=0,
        sleep=lambda _s: _noop_coro(),
    )

    from tesla_osint.storage import CameraState

    with StateStore(settings.db_path) as store:
        # cam_a was polled more recently than cam_b -> cam_b must be polled first
        store.upsert_camera_state(CameraState(camera_id="cam_a", last_poll_at=9950.0))
        store.upsert_camera_state(CameraState(camera_id="cam_b", last_poll_at=9000.0))

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            s1 = await poll_once(
                [cam_a, cam_b],
                settings,
                store,
                client=client,
                limiter=limiter,
                now_fn=lambda: now[0],
                upload_raw=False,
            )
            assert requested_order == ["cam_b", "cam_a"]
            assert s1.not_modified == 1
            assert store.get_camera_state("cam_a").consecutive_unchanged == 1
            assert store.get_camera_state("cam_b").consecutive_unchanged == 0

            # 2 more 304 responses trip stale backoff for cam_a
            for _ in range(2):
                now[0] += 10.0
                await poll_once(
                    [cam_a],
                    settings,
                    store,
                    client=client,
                    limiter=limiter,
                    now_fn=lambda: now[0],
                    upload_raw=False,
                )
            st_a = store.get_camera_state("cam_a")
            assert st_a.consecutive_unchanged == 3
            assert st_a.backoff_until is not None and st_a.backoff_until > now[0]

            # Next poll skips cam_a due to stale backoff
            now[0] += 10.0
            s_skip = await poll_once(
                [cam_a],
                settings,
                store,
                client=client,
                limiter=limiter,
                now_fn=lambda: now[0],
                upload_raw=False,
            )
            assert s_skip.requested == 0
            assert s_skip.skipped_backoff == 1

            # After backoff expires and fresh 200 arrives, counter resets to 0
            mode["cam_a"] = 200
            now[0] = st_a.backoff_until + 1.0
            s_rec = await poll_once(
                [cam_a],
                settings,
                store,
                client=client,
                limiter=limiter,
                now_fn=lambda: now[0],
                upload_raw=False,
            )
            assert s_rec.saved == 1
            assert store.get_camera_state("cam_a").consecutive_unchanged == 0
            assert store.get_camera_state("cam_a").backoff_until is None


def test_detector_skips_stage1_upload_by_default(tmp_path: Path, monkeypatch) -> None:
    from tesla_osint.detector import DetectionBox, process_unprocessed_frames

    calls: list[object] = []
    monkeypatch.setattr(
        "tesla_osint.detector.upload_batch_if_configured",
        lambda *args, **kwargs: calls.append((args, kwargs)) or {},
    )
    settings = Settings(data_dir=tmp_path, gcs_bucket="fake-bucket")
    settings.ensure_dirs()
    frame_p = settings.raw_dir / "f1.jpg"
    Image.new("RGB", (200, 200), color=(210, 180, 110)).save(frame_p, format="JPEG")

    class _FakeDetector:
        def detect(self, _img: Image.Image) -> list[DetectionBox]:
            return [DetectionBox(x1=20, y1=20, x2=120, y2=120, conf=0.9, class_id=2)]

    with StateStore(settings.db_path) as store:
        store.insert_frame(
            frame_id="f1",
            camera_id="100",
            captured_at=1000.0,
            last_modified=None,
            sha256="s1",
            width=200,
            height=200,
            mean_luma=150.0,
            is_daytime=True,
            local_path=str(frame_p),
        )
        summary = process_unprocessed_frames(settings, store, detector=_FakeDetector())
        assert summary["candidates_saved"] == 1
        assert calls == []
        assert (settings.crops_dir / "f1_det000.jpg").exists()
        assert (settings.context_dir / "f1_det000.jpg").exists()


def test_sweep_candidate_assets_prunes_dead_ends_only(tmp_path: Path) -> None:
    from tesla_osint.retention import sweep_candidate_assets

    settings = Settings(data_dir=tmp_path)
    settings.ensure_dirs()
    now_ts = 1_800_000_000.0
    old_ts = now_ts - 72 * 3600.0

    with StateStore(settings.db_path) as store:
        store.insert_frame(
            frame_id="f1",
            camera_id="1",
            captured_at=old_ts,
            last_modified=None,
            sha256="s1",
            width=640,
            height=480,
            mean_luma=120.0,
            is_daytime=True,
            local_path=str(settings.raw_dir / "f1.jpg"),
        )

        def _add(cid: str, w: int, h: int, heur: float, emb: float | None, verdict: str | None, lbl: str | None) -> tuple[Path, Path]:
            cp = settings.crops_dir / f"{cid}.jpg"
            xp = settings.context_dir / f"{cid}.jpg"
            cp.write_bytes(b"crop")
            xp.write_bytes(b"ctx")
            store.insert_candidate(
                candidate_id=cid,
                frame_id="f1",
                camera_id="1",
                bbox=[0, 0, w, h],
                crop_width=w,
                crop_height=h,
                yolo_conf=0.8,
                heuristic_score=heur,
                heuristic_details={},
                crop_path=str(cp),
                context_path=str(xp),
                embedding_score=emb,
            )
            store._conn.execute("UPDATE candidates SET created_at = ? WHERE candidate_id = ?", (old_ts, cid))
            if verdict:
                store.update_candidate_vlm(candidate_id=cid, verdict=verdict, confidence=0.9, payload={})
            if lbl:
                store.update_candidate_human_labels({cid: lbl})
            store._conn.commit()
            return cp, xp

        low_c, low_x = _add("low_heur", 80, 80, 0.20, None, None, None)
        small_c, small_x = _add("small", 40, 80, 0.80, None, None, None)
        rej_c, rej_x = _add("rejected", 80, 80, 0.80, 0.50, "not_cybercab", None)
        s2_c, s2_x = _add("stage2_low", 80, 80, 0.80, 0.20, None, None)
        hit_c, hit_x = _add("hit", 80, 80, 0.80, 0.80, "confirmed_cybercab", None)
        lbl_c, lbl_x = _add("labeled", 80, 80, 0.20, None, "not_cybercab", "hard_negative")
        q_c, q_x = _add("queued", 80, 80, 0.80, 0.60, None, None)

        res = sweep_candidate_assets(settings, store, now_ts=now_ts)
        assert res["candidate_assets_pruned"] == 8
        for p in (low_c, low_x, small_c, small_x, rej_c, rej_x, s2_c, s2_x):
            assert not p.exists()
        for p in (hit_c, hit_x, lbl_c, lbl_x, q_c, q_x):
            assert p.exists()


def test_lazy_som_skips_low_heuristic_and_small_crops(tmp_path: Path) -> None:
    from tesla_osint.detector import DetectionBox, process_unprocessed_frames

    settings = Settings(data_dir=tmp_path, gcs_bucket=None)
    settings.ensure_dirs()
    frame_p = settings.raw_dir / "f_som.jpg"
    # Solid champagne-gold image yields high heuristic score for large box
    Image.new("RGB", (400, 300), color=(210, 180, 110)).save(frame_p, format="JPEG")

    class _FakeDetector:
        def detect(self, _img: Image.Image) -> list[DetectionBox]:
            return [
                DetectionBox(x1=10, y1=10, x2=150, y2=150, conf=0.95, class_id=2),  # big gold -> SoM
                DetectionBox(x1=200, y1=10, x2=235, y2=45, conf=0.90, class_id=2),  # small -> no SoM
            ]

    with StateStore(settings.db_path) as store:
        store.insert_frame(
            frame_id="f_som",
            camera_id="100",
            captured_at=1000.0,
            last_modified=None,
            sha256="ssom",
            width=400,
            height=300,
            mean_luma=150.0,
            is_daytime=True,
            local_path=str(frame_p),
        )
        # Force high som_min_crop_dim=56; second box padded (35*1.5=52px) stays < 56px
        summary = process_unprocessed_frames(
            settings,
            store,
            detector=_FakeDetector(),
            min_heuristic_to_save=0.0,
            som_min_heuristic=0.32,
            som_min_crop_dim=56,
        )
        assert summary["candidates_saved"] == 2
        assert summary["som_generated"] == 1
        assert (settings.crops_dir / "f_som_det000.jpg").exists()
        assert (settings.context_dir / "f_som_det000.jpg").exists()
        assert (settings.crops_dir / "f_som_det001.jpg").exists()
        assert not (settings.context_dir / "f_som_det001.jpg").exists()

        rows = {
            r["candidate_id"]: r["context_path"]
            for r in store.get_top_candidates(limit=10, min_heuristic=0.0)
        }
        assert rows["f_som_det000"] is not None
        assert rows["f_som_det001"] is None


def test_stale_backoff_duration_jitter() -> None:
    from tesla_osint.poller import _stale_backoff_duration

    settings = Settings(stale_backoff_sec=3600, stale_backoff_jitter_sec=600)
    samples = [_stale_backoff_duration(settings) for _ in range(50)]
    assert all(3000.0 <= s <= 4200.0 for s in samples)
    assert len(set(samples)) > 1


@pytest.mark.asyncio
async def test_poll_once_evaluates_expires_just_in_time_and_sorts_by_ready_at(
    tmp_path: Path,
) -> None:
    from tesla_osint.storage import CameraState

    jpg_early = _jpeg_bytes((200, 170, 95))
    jpg_late = _jpeg_bytes((195, 165, 90))
    requested_order: list[str] = []
    now = [1001.0]

    def handler(request: httpx.Request) -> httpx.Response:
        cam_id = "cam_early" if "cam_early" in str(request.url) else "cam_late"
        requested_order.append(cam_id)
        # Simulate queue elapsed time during the cycle so cam_late expires before its turn
        if cam_id == "cam_early":
            now[0] = 1003.0
            return httpx.Response(200, content=jpg_early)
        return httpx.Response(200, content=jpg_late)

    settings = Settings(
        data_dir=tmp_path,
        min_poll_interval_sec=0,
        max_concurrency=1,
        jitter_ms_min=0,
        jitter_ms_max=0,
        respect_expires_header=True,
    )
    cam_late = CameraRecord(camera_id="cam_late", location_name="Late")
    cam_early = CameraRecord(camera_id="cam_early", location_name="Early")
    limiter = SlidingWindowRateLimiter(
        max_requests_per_5min=100,
        max_rps=100.0,
        jitter_ms_min=0,
        jitter_ms_max=0,
        sleep=lambda _s: _noop_coro(),
    )

    with StateStore(settings.db_path) as store:
        store.upsert_camera_state(
            CameraState(camera_id="cam_early", last_poll_at=1000.0, expires_at=1000.0)
        )
        store.upsert_camera_state(
            CameraState(camera_id="cam_late", last_poll_at=1005.0, expires_at=1002.0)
        )

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            stats = await poll_once(
                [cam_late, cam_early],
                settings,
                store,
                client=client,
                limiter=limiter,
                now_fn=lambda: now[0],
                upload_raw=False,
            )

        assert requested_order == ["cam_early", "cam_late"]
        assert stats.requested == 2
        assert stats.skipped_unexpired == 0
        assert stats.saved == 2


def test_prune_before_deletes_old_frames_candidates_and_files_only(tmp_path: Path) -> None:
    from tesla_osint.storage import CameraState

    settings = Settings(data_dir=tmp_path)
    settings.ensure_dirs()
    manifests_dir = tmp_path / "manifests"
    manifests_dir.mkdir(parents=True, exist_ok=True)

    old_frame = settings.raw_dir / "old.jpg"
    new_frame = settings.raw_dir / "new.jpg"
    old_crop = settings.crops_dir / "old_c.jpg"
    new_crop = settings.crops_dir / "new_c.jpg"
    old_ctx = settings.context_dir / "old_ctx.jpg"
    old_mf = manifests_dir / "cycle_1000.json"
    new_mf = manifests_dir / "cycle_2000.json"
    for p in (old_frame, new_frame, old_crop, new_crop, old_ctx, old_mf, new_mf):
        p.write_bytes(b"data")

    with StateStore(settings.db_path) as store:
        store.upsert_camera_state(
            CameraState(camera_id="cam_1", last_poll_at=1900.0, expires_at=2200.0)
        )
        store.register_placeholder("deadbeef")
        store.insert_frame(
            frame_id="f_old",
            camera_id="cam_1",
            captured_at=1000.0,
            last_modified=None,
            sha256="s_old",
            width=640,
            height=480,
            mean_luma=120.0,
            is_daytime=True,
            local_path=str(old_frame),
        )
        store.insert_frame(
            frame_id="f_new",
            camera_id="cam_1",
            captured_at=2000.0,
            last_modified=None,
            sha256="s_new",
            width=640,
            height=480,
            mean_luma=120.0,
            is_daytime=True,
            local_path=str(new_frame),
        )
        store.insert_candidate(
            candidate_id="c_old",
            frame_id="f_old",
            camera_id="cam_1",
            bbox=[0, 0, 80, 80],
            crop_width=80,
            crop_height=80,
            yolo_conf=0.9,
            heuristic_score=0.5,
            heuristic_details={},
            crop_path=str(old_crop),
            context_path=str(old_ctx),
        )
        store.insert_candidate(
            candidate_id="c_new",
            frame_id="f_new",
            camera_id="cam_1",
            bbox=[0, 0, 80, 80],
            crop_width=80,
            crop_height=80,
            yolo_conf=0.9,
            heuristic_score=0.5,
            heuristic_details={},
            crop_path=str(new_crop),
        )

        res1 = store.prune_before(1500.0, delete_local_files=True, manifests_dir=manifests_dir)
        assert res1 == {
            "frames_deleted": 1,
            "candidates_deleted": 1,
            "files_deleted": 3,
            "manifests_deleted": 1,
            "vacuumed": 1,
        }
        assert not old_frame.exists()
        assert not old_crop.exists()
        assert not old_ctx.exists()
        assert not old_mf.exists()
        assert new_frame.exists()
        assert new_crop.exists()
        assert new_mf.exists()
        assert store.get_camera_state("cam_1").last_poll_at == 1900.0
        assert store.count_placeholders() == 1
        assert store.get_stats_summary()["frames"]["total"] == 1
        assert store.get_stats_summary()["candidates_total"] == 1

        # Second call must be a fast idempotent no-op without VACUUM
        res2 = store.prune_before(1500.0, delete_local_files=True, manifests_dir=manifests_dir)
        assert res2["frames_deleted"] == 0
        assert res2["candidates_deleted"] == 0
        assert res2["vacuumed"] == 0


