"""Tests for Stage-3 VLM JSON parsing, dry-run payloads, and camera-grouped splits."""

from __future__ import annotations

from pathlib import Path

from PIL import Image

from tesla_osint.embeddings import build_camera_grouped_splits
from tesla_osint.verifier import VerificationResult, parse_verification_json, verify_dry_run


def test_parse_verification_json_handles_fences() -> None:
    raw = """Here is the result:
    ```json
    {
      "observed_cues": ["metallic gold fastback", "solid rear hatch"],
      "confuser_check": "Smaller than Model Y Juniper; no roof LiDAR.",
      "image_quality": "clear",
      "verdict": "possible_needs_review",
      "confidence": 0.72
    }
    ```
    """
    parsed = parse_verification_json(raw)
    assert isinstance(parsed, VerificationResult)
    assert parsed.verdict == "possible_needs_review"
    assert parsed.confidence == 0.72


def test_verify_dry_run_includes_metadata(tmp_path: Path) -> None:
    crop_p = tmp_path / "crop.jpg"
    ctx_p = tmp_path / "ctx.jpg"
    Image.new("RGB", (64, 64), color=(190, 165, 110)).save(crop_p, format="JPEG")
    Image.new("RGB", (320, 180), color=(90, 90, 90)).save(ctx_p, format="JPEG")

    cand = {
        "candidate_id": "c1",
        "camera_id": "200",
        "is_daytime": 1,
        "yolo_conf": 0.88,
        "heuristic_score": 0.81,
        "crop_path": str(crop_p),
        "context_path": str(ctx_p),
    }
    payload = verify_dry_run(cand)
    assert payload["mode"] == "dry-run"
    assert payload["crop_exists"] is True
    assert payload["context_exists"] is True
    assert "camera_id=200" in payload["user_prompt"]
    assert "verdict" in payload["schema_fields"]


def test_camera_grouped_splits_have_zero_overlap() -> None:
    records = [
        {"camera_id": f"cam_{i % 10}", "idx": i}
        for i in range(100)
    ]
    train, val, test = build_camera_grouped_splits(
        records, val_frac=0.2, test_frac=0.2, seed=123
    )
    train_cams = {r["camera_id"] for r in train}
    val_cams = {r["camera_id"] for r in val}
    test_cams = {r["camera_id"] for r in test}

    assert train and val and test
    assert len(train) + len(val) + len(test) == len(records)
    assert train_cams.isdisjoint(val_cams)
    assert train_cams.isdisjoint(test_cams)
    assert val_cams.isdisjoint(test_cams)


def test_store_labels_stats_and_interactive_review(tmp_path: Path) -> None:
    from tesla_osint.review import generate_review_html
    from tesla_osint.storage import StateStore

    crop_p = tmp_path / "crop.jpg"
    ctx_p = tmp_path / "ctx.jpg"
    Image.new("RGB", (64, 64), color=(190, 165, 110)).save(crop_p, format="JPEG")
    Image.new("RGB", (160, 90), color=(90, 90, 90)).save(ctx_p, format="JPEG")

    with StateStore(tmp_path / "state.db") as store:
        store.insert_frame(
            frame_id="f1",
            camera_id="200",
            captured_at=1700000000.0,
            last_modified=None,
            sha256="deadbeef",
            width=1920,
            height=1080,
            mean_luma=120.0,
            is_daytime=True,
            local_path=str(ctx_p),
        )
        store.insert_candidate(
            candidate_id="c1",
            frame_id="f1",
            camera_id="200",
            bbox=[10, 10, 74, 74],
            crop_width=64,
            crop_height=64,
            yolo_conf=0.88,
            heuristic_score=0.45,
            heuristic_details={"gold_frac": 0.4},
            crop_path=str(crop_p),
            context_path=str(ctx_p),
        )
        store.update_candidate_vlm(
            candidate_id="c1",
            verdict="possible_needs_review",
            confidence=0.68,
            payload={"confuser_check": "Looks compact, no roof LiDAR."},
        )
        updated = store.update_candidate_human_labels({"c1": "tesla_cybercab", "missing": "hard_negative"})
        assert updated == 1

        stats = store.get_stats_summary()
        assert stats["frames"]["total"] == 1
        assert stats["candidates_total"] == 1
        assert stats["vlm_verdicts"] == {"possible_needs_review": 1}
        assert stats["human_labels"] == {"tesla_cybercab": 1}
        assert len(stats["recent_hits"]) == 1

        out_html = tmp_path / "review.html"
        count = generate_review_html(store, out_html, limit=10)
        assert count == 1
        content = out_html.read_text(encoding="utf-8")
        assert "Download labels.json" in content
        assert 'data-label="tesla_cybercab"' in content
        assert 'data-label="hard_negative"' in content
        assert "tesla_osint_labels_v1" in content


def test_missing_crop_marked_missing_asset(tmp_path: Path) -> None:
    from tesla_osint.config import Settings
    from tesla_osint.storage import StateStore
    from tesla_osint.verifier import run_verification_batch

    settings = Settings(data_dir=tmp_path, gcs_bucket=None)
    with StateStore(settings.db_path) as store:
        store.insert_frame(
            frame_id="f1",
            camera_id="93",
            captured_at=1700000000.0,
            last_modified=None,
            sha256="abc123",
            width=1920,
            height=1080,
            mean_luma=120.0,
            is_daytime=True,
            local_path=str(tmp_path / "missing_frame.jpg"),
        )
        store.insert_candidate(
            candidate_id="missing_c1",
            frame_id="f1",
            camera_id="93",
            bbox=[0, 0, 80, 80],
            crop_width=80,
            crop_height=80,
            yolo_conf=0.8,
            heuristic_score=0.5,
            heuristic_details={},
            crop_path=str(tmp_path / "missing_crop.jpg"),
            context_path=str(tmp_path / "missing_ctx.jpg"),
        )
        results = run_verification_batch(settings, store, provider="gemini", limit=5)
        assert results == [
            {"candidate_id": "missing_c1", "verdict": "missing_asset", "confidence": 0.0}
        ]
        # Subsequent unverified-only fetch should no longer include missing_c1
        assert store.get_top_candidates(limit=5, unverified_only=True) == []


def test_corrupt_crop_marked_missing_asset(tmp_path: Path) -> None:
    from tesla_osint.config import Settings
    from tesla_osint.storage import StateStore
    from tesla_osint.verifier import run_verification_batch

    corrupt_crop = tmp_path / "corrupt_crop.jpg"
    corrupt_crop.write_bytes(b"\xff\xd8\xffbad_jpeg_bytes")

    settings = Settings(data_dir=tmp_path, gcs_bucket=None)
    with StateStore(settings.db_path) as store:
        store.insert_frame(
            frame_id="f1",
            camera_id="93",
            captured_at=1700000000.0,
            last_modified=None,
            sha256="abc123",
            width=1920,
            height=1080,
            mean_luma=120.0,
            is_daytime=True,
            local_path=str(tmp_path / "frame.jpg"),
        )
        store.insert_candidate(
            candidate_id="corrupt_c1",
            frame_id="f1",
            camera_id="93",
            bbox=[0, 0, 80, 80],
            crop_width=80,
            crop_height=80,
            yolo_conf=0.8,
            heuristic_score=0.5,
            heuristic_details={},
            crop_path=str(corrupt_crop),
            context_path=str(tmp_path / "missing_ctx.jpg"),
        )
        results = run_verification_batch(settings, store, provider="gemini", limit=5)
        assert results == [
            {"candidate_id": "corrupt_c1", "verdict": "missing_asset", "confidence": 0.0}
        ]
        assert not corrupt_crop.exists()
        assert store.get_top_candidates(limit=5, unverified_only=True) == []


def test_real_exemplars_loaded_and_labeled() -> None:
    from tesla_osint.verifier import format_exemplar_label, load_exemplars

    exemplars = load_exemplars(Path("assets/exemplars"))
    assert len(exemplars) == 10
    stems = [s for s, _ in exemplars]
    assert sum(1 for s in stems if s.startswith("cybercab_")) == 6
    assert sum(1 for s in stems if s.startswith("neg_")) == 4
    assert "CONFIRMED Tesla Cybercab" in format_exemplar_label("cybercab_01_rear_high_cam565")
    assert "CONFIRMED Tesla Cybercab" in format_exemplar_label("cybercab_04_night_front_right")
    assert "NOT a Cybercab" in format_exemplar_label("neg_01_warm_suv_cam380")
    assert "NOT a Cybercab" in format_exemplar_label("neg_04_night_lightbar_suv_cam584")


def test_confirmation_gate_demotes_low_conf_blurry_small_and_night_glare() -> None:
    from tesla_osint.config import Settings
    from tesla_osint.verifier import VerificationResult, apply_confirmation_gate

    settings = Settings()

    def _vr(quality: str, conf: float) -> VerificationResult:
        return VerificationResult(
            observed_cues=["gold paint"],
            confuser_check="checked",
            image_quality=quality,  # type: ignore[arg-type]
            verdict="confirmed_cybercab",
            confidence=conf,
        )

    # 1. Clear day 0.96 -> confirmed
    v, p = apply_confirmation_gate(_vr("clear", 0.96), {"crop_width": 120, "crop_height": 90, "is_daytime": 1}, settings)
    assert v == "confirmed_cybercab"
    assert "demoted_reason" not in p

    # 2. Clear day 0.91 -> demoted
    v, p = apply_confirmation_gate(_vr("clear", 0.91), {"crop_width": 120, "crop_height": 90, "is_daytime": 1}, settings)
    assert v == "possible_needs_review"
    assert p["demoted_reason"] == "day_conf_below_threshold"

    # 3. Blurry day 0.99 -> demoted
    v, p = apply_confirmation_gate(_vr("blurry", 0.99), {"crop_width": 120, "crop_height": 90, "is_daytime": 1}, settings)
    assert v == "possible_needs_review"
    assert p["demoted_reason"] == "quality_blurry"

    # 4. Small 48x48 crop -> demoted
    v, p = apply_confirmation_gate(_vr("clear", 0.99), {"crop_width": 48, "crop_height": 48, "is_daytime": 1}, settings)
    assert v == "possible_needs_review"
    assert p["demoted_reason"] == "small_crop"

    # 5. night_glare 0.95 -> demoted
    v, p = apply_confirmation_gate(_vr("night_glare", 0.95), {"crop_width": 120, "crop_height": 90, "is_daytime": 0}, settings)
    assert v == "possible_needs_review"
    assert p["demoted_reason"] == "night_conf_below_threshold"

    # 6. night_glare 0.99 -> confirmed
    v, _ = apply_confirmation_gate(_vr("night_glare", 0.99), {"crop_width": 120, "crop_height": 90, "is_daytime": 0}, settings)
    assert v == "confirmed_cybercab"


def test_regate_unlabeled_hits_preserves_human_labels_and_demotes_noisy(tmp_path: Path) -> None:
    from tesla_osint.config import Settings
    from tesla_osint.storage import StateStore
    from tesla_osint.verifier import regate_unlabeled_hits

    settings = Settings(data_dir=tmp_path)
    with StateStore(settings.db_path) as store:
        store.insert_frame(
            frame_id="f1",
            camera_id="1",
            captured_at=1700000000.0,
            last_modified=None,
            sha256="h1",
            width=1920,
            height=1080,
            mean_luma=120.0,
            is_daytime=True,
            local_path=str(tmp_path / "f1.jpg"),
        )
        for cid, q, conf, hlbl in [
            ("c_human", "blurry", 0.85, "tesla_cybercab"),
            ("c_noisy", "blurry", 0.98, None),
            ("c_low", "clear", 0.90, None),
            ("c_keep", "clear", 0.99, None),
        ]:
            store.insert_candidate(
                candidate_id=cid,
                frame_id="f1",
                camera_id="1",
                bbox=[0, 0, 100, 80],
                crop_width=100,
                crop_height=80,
                yolo_conf=0.9,
                heuristic_score=0.6,
                heuristic_details={},
                crop_path=str(tmp_path / f"{cid}.jpg"),
            )
            store.update_candidate_vlm(
                candidate_id=cid,
                verdict="confirmed_cybercab",
                confidence=conf,
                payload={
                    "observed_cues": ["gold"],
                    "confuser_check": "ok",
                    "image_quality": q,
                    "verdict": "confirmed_cybercab",
                    "confidence": conf,
                },
            )
            if hlbl:
                store.update_candidate_human_labels({cid: hlbl})

        summary = regate_unlabeled_hits(store, settings)
        assert summary["checked"] == 3
        assert summary["kept_confirmed"] == 1
        assert summary["demoted_to_review"] == 2

        rows = {
            r[0]: r[1]
            for r in store._conn.execute("SELECT candidate_id, vlm_verdict FROM candidates").fetchall()
        }
        assert rows["c_human"] == "confirmed_cybercab"
        assert rows["c_noisy"] == "possible_needs_review"
        assert rows["c_low"] == "possible_needs_review"
        assert rows["c_keep"] == "confirmed_cybercab"


def test_active_learning_selection_and_html(tmp_path: Path) -> None:
    from tesla_osint.review import generate_active_learning_html, select_active_learning_candidates
    from tesla_osint.storage import StateStore

    crop_p = tmp_path / "crop.jpg"
    ctx_p = tmp_path / "ctx.jpg"
    Image.new("RGB", (100, 80), color=(190, 165, 110)).save(crop_p, format="JPEG")
    Image.new("RGB", (160, 90), color=(60, 60, 65)).save(ctx_p, format="JPEG")

    with StateStore(tmp_path / "al.db") as store:
        store.insert_frame(
            frame_id="f_night", camera_id="10", captured_at=1700001000.0,
            last_modified=None, sha256="n1", width=1920, height=1080,
            mean_luma=30.0, is_daytime=False, local_path=str(ctx_p),
        )
        store.insert_frame(
            frame_id="f_day", camera_id="20", captured_at=1700000500.0,
            last_modified=None, sha256="d1", width=1920, height=1080,
            mean_luma=130.0, is_daytime=True, local_path=str(ctx_p),
        )
        specs = [
            ("c_night_hit", "f_night", "10", "confirmed_cybercab", 0.92, "night_glare", 0.7),
            ("c_border", "f_day", "20", "possible_needs_review", 0.71, "blurry", 0.5),
            ("c_qbc", "f_day", "20", "confirmed_cybercab", 0.99, "clear", 0.65),
            ("c_neg", "f_night", "10", "not_cybercab", 0.95, "night_glare", 0.55),
        ]
        for cid, fid, cam, verdict, conf, q, hs in specs:
            store.insert_candidate(
                candidate_id=cid, frame_id=fid, camera_id=cam, bbox=[0, 0, 100, 80],
                crop_width=100, crop_height=80, yolo_conf=0.88, heuristic_score=hs,
                heuristic_details={}, crop_path=str(crop_p), context_path=str(ctx_p),
            )
            store.update_candidate_vlm(
                candidate_id=cid, verdict=verdict, confidence=conf,
                payload={"observed_cues": [], "confuser_check": "x", "image_quality": q, "verdict": verdict, "confidence": conf},
            )

        selected = select_active_learning_candidates(store)
        buckets = {r["candidate_id"]: r["al_bucket"] for r in selected}
        assert buckets["c_night_hit"] == "NIGHT_GLARE_HIT"
        assert buckets["c_border"] == "BORDERLINE_REVIEW"
        assert buckets["c_qbc"] == "MODEL_DISAGREEMENT"
        assert buckets["c_neg"] == "HARD_NEG_CHECK"

        out_html = tmp_path / "al.html"
        meta = generate_active_learning_html(store, out_html, candidates=selected)
        assert meta["total"] == 4
        text = out_html.read_text(encoding="utf-8")
        assert "Download labels.json" in text
        assert "NIGHT / GLARE HIT" in text
        assert "MODEL DISAGREEMENT" in text


def test_sanitize_plate_boxes_and_parse_compat() -> None:
    from tesla_osint.verifier import parse_verification_json, sanitize_plate_boxes

    # Valid boxes clamped cleanly; oversized / degenerate / invalid boxes rejected
    cleaned = sanitize_plate_boxes([
        [700, 580, 770, 680],      # valid
        [-10, 50, 90, 140],        # clamped to y1=0
        [100, 100, 700, 800],      # oversized (600x700) -> rejected
        [100, 100, 102, 102],      # too small -> rejected
        ["bad", 1, 2, 3],          # invalid -> rejected
        [600, 200, 660, 290],      # valid (2nd box)
        [500, 300, 560, 390],      # valid 3rd box -> capped at 2
    ])
    assert cleaned == [[700, 580, 770, 680], [0, 50, 90, 140]]

    # Legacy JSON without plate_boxes parses with empty default
    legacy = parse_verification_json(
        '{"observed_cues": ["gold"], "confuser_check": "ok", "image_quality": "clear", '
        '"verdict": "confirmed_cybercab", "confidence": 0.99}'
    )
    assert legacy.plate_boxes == []

    # New JSON with plate_boxes parses and validates cleanly
    with_plate = parse_verification_json(
        '{"observed_cues": ["gold"], "confuser_check": "ok", "image_quality": "clear", '
        '"verdict": "confirmed_cybercab", "confidence": 0.99, '
        '"plate_boxes": [[720, 590, 790, 690], [0, 0, 900, 900]]}'
    )
    assert with_plate.plate_boxes == [[720, 590, 790, 690]]


def test_legacy_label_classes_removed_and_remapped(tmp_path: Path) -> None:
    from tesla_osint.review import LABEL_CLASSES
    from tesla_osint.storage import StateStore

    keys = [k for k, _ in LABEL_CLASSES]
    assert keys == ["tesla_cybercab", "hard_negative", "unidentifiable"]

    with StateStore(tmp_path / "state.db") as store:
        store.insert_frame(
            frame_id="f1",
            camera_id="1",
            captured_at=1000.0,
            last_modified=None,
            sha256="s1",
            width=640,
            height=480,
            mean_luma=120.0,
            is_daytime=True,
            local_path=str(tmp_path / "f1.jpg"),
        )
        for cid in ("c1", "c2"):
            store.insert_candidate(
                candidate_id=cid,
                frame_id="f1",
                camera_id="1",
                bbox=[0, 0, 80, 80],
                crop_width=80,
                crop_height=80,
                yolo_conf=0.9,
                heuristic_score=0.5,
                heuristic_details={},
                crop_path=str(tmp_path / f"{cid}.jpg"),
            )
        store.update_candidate_human_labels({"c1": "waymo", "c2": "tesla_other"})
        labels = {r["candidate_id"]: r["human_label"] for r in store.get_labeled_candidates()}
        assert labels == {"c1": "hard_negative", "c2": "hard_negative"}

        # Simulate legacy DB rows before re-running _migrate_schema
        store._conn.execute("UPDATE candidates SET human_label = 'waymo' WHERE candidate_id = 'c1'")
        store._conn.execute("UPDATE candidates SET human_label = 'tesla_other' WHERE candidate_id = 'c2'")
        store._conn.commit()
        store._migrate_schema()
        labels_after = {r["candidate_id"]: r["human_label"] for r in store.get_labeled_candidates()}
        assert labels_after == {"c1": "hard_negative", "c2": "hard_negative"}


def test_verify_with_gemini_context_cache_and_fallback(tmp_path: Path) -> None:
    from types import SimpleNamespace

    from tesla_osint.config import Settings
    from tesla_osint.verifier import _GEMINI_CACHES, verify_with_gemini

    crop_p = tmp_path / "crop.jpg"
    crop_p.write_bytes(b"fake-crop")
    ex_p = tmp_path / "cybercab_01.jpg"
    ex_p.write_bytes(b"fake-ex")
    cand = {
        "candidate_id": "c1",
        "camera_id": "10",
        "crop_path": str(crop_p),
        "is_daytime": 1,
        "yolo_conf": 0.9,
        "heuristic_score": 0.8,
    }
    ok_json = (
        '{"observed_cues": ["gold"], "confuser_check": "ok", "image_quality": "clear", '
        '"verdict": "not_cybercab", "confidence": 0.95, "plate_boxes": []}'
    )
    calls: list[object] = []

    class _FakeModels:
        def __init__(self, fail_cached: bool = False) -> None:
            self.fail_cached = fail_cached

        def generate_content(self, *, model, contents, config):
            calls.append((model, contents, config))
            if self.fail_cached and getattr(config, "cached_content", None):
                raise RuntimeError("cache expired")
            return SimpleNamespace(text=ok_json)

    settings = Settings(data_dir=tmp_path)
    fake_client = SimpleNamespace(models=_FakeModels(fail_cached=False))
    res = verify_with_gemini(
        cand,
        settings,
        exemplars=[("cybercab_01", ex_p)],
        client=fake_client,
        cached_content="projects/p/locations/global/cachedContents/123",
    )
    assert res.verdict == "not_cybercab"
    assert len(calls) == 1
    assert calls[0][2].cached_content == "projects/p/locations/global/cachedContents/123"
    assert calls[0][2].system_instruction is None
    assert len(calls[0][1]) == 2  # prompt + crop only (no inline exemplars)

    # Now test fallback when cached_content call fails
    calls.clear()
    _GEMINI_CACHES.clear()
    fake_client_fb = SimpleNamespace(models=_FakeModels(fail_cached=True))
    res_fb = verify_with_gemini(
        cand,
        settings,
        exemplars=[("cybercab_01", ex_p)],
        client=fake_client_fb,
        cached_content="projects/p/locations/global/cachedContents/expired",
    )
    assert res_fb.verdict == "not_cybercab"
    assert len(calls) == 2
    assert calls[1][2].cached_content is None
    assert calls[1][2].system_instruction is not None
    assert len(calls[1][1]) == 4  # exemplar label + exemplar img + prompt + crop


def test_get_gemini_cache_status_reports_active_and_error(tmp_path: Path) -> None:
    from types import SimpleNamespace

    from tesla_osint.verifier import (
        _GEMINI_CACHE_DISABLED,
        _GEMINI_CACHE_LAST_ERROR,
        _GEMINI_CACHES,
        _get_or_create_gemini_cache,
        get_gemini_cache_status,
    )

    ex_p = tmp_path / "cybercab_01.jpg"
    ex_p.write_bytes(b"ex-bytes")
    exemplars = [("cybercab_01", ex_p)]

    _GEMINI_CACHES.clear()
    _GEMINI_CACHE_DISABLED.clear()
    _GEMINI_CACHE_LAST_ERROR.clear()

    ok_client = SimpleNamespace(
        caches=SimpleNamespace(create=lambda **_kw: SimpleNamespace(name="cache/ok-1"))
    )
    name = _get_or_create_gemini_cache(ok_client, "gemini-test-ok", "sys", exemplars, ttl_sec=3600)
    assert name == "cache/ok-1"
    st_ok = get_gemini_cache_status("gemini-test-ok", "sys", exemplars)
    assert st_ok["active"] is True
    assert st_ok["disabled"] is False
    assert st_ok["error"] is None

    def _boom(**_kw):
        raise ValueError("region unsupported")

    bad_client = SimpleNamespace(caches=SimpleNamespace(create=_boom))
    bad_name = _get_or_create_gemini_cache(bad_client, "gemini-test-bad", "sys", exemplars, ttl_sec=3600)
    assert bad_name is None
    st_bad = get_gemini_cache_status("gemini-test-bad", "sys", exemplars)
    assert st_bad["active"] is False
    assert st_bad["disabled"] is True
    assert "region unsupported" in (st_bad["error"] or "")

    _GEMINI_CACHES.clear()
    _GEMINI_CACHE_DISABLED.clear()
    _GEMINI_CACHE_LAST_ERROR.clear()

