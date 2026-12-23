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
