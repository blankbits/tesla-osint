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
        updated = store.update_candidate_human_labels({"c1": "tesla_cybercab", "missing": "waymo"})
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
            bbox=[0, 0, 50, 50],
            crop_width=50,
            crop_height=50,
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


def test_real_exemplars_loaded_and_labeled() -> None:
    from tesla_osint.verifier import format_exemplar_label, load_exemplars

    exemplars = load_exemplars(Path("assets/exemplars"))
    assert len(exemplars) == 7
    stems = [s for s, _ in exemplars]
    assert sum(1 for s in stems if s.startswith("cybercab_")) == 6
    assert sum(1 for s in stems if s.startswith("neg_")) == 1
    assert "CONFIRMED Tesla Cybercab" in format_exemplar_label("cybercab_01_rear_high_cam565")
    assert "CONFIRMED Tesla Cybercab" in format_exemplar_label("cybercab_04_night_front_right")
    assert "NOT a Cybercab" in format_exemplar_label("neg_01_warm_suv_cam380")
