"""Tests for Stage-2 training exclusions, seed isolation, and embedding queue gating."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image

from tesla_osint.embeddings import compute_threshold_sweep, train_embedding_classifier
from tesla_osint.storage import StateStore


def _make_crop(path: Path, color: tuple[int, int, int]) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (64, 64), color=color).save(path, format="JPEG")
    return path


def test_get_unscored_and_min_embedding_gating(tmp_path: Path) -> None:
    db_path = tmp_path / "state.db"
    with StateStore(db_path) as store:
        store.insert_frame(
            frame_id="f1",
            camera_id="100",
            captured_at=1000.0,
            last_modified=None,
            sha256="s1",
            width=640,
            height=480,
            mean_luma=120.0,
            is_daytime=True,
            local_path=str(tmp_path / "f1.jpg"),
        )
        # Below heuristic gate (0.20)
        store.insert_candidate(
            candidate_id="low_heur",
            frame_id="f1",
            camera_id="100",
            bbox=[0, 0, 50, 50],
            crop_width=50,
            crop_height=50,
            yolo_conf=0.8,
            heuristic_score=0.20,
            heuristic_details={},
            crop_path=str(tmp_path / "low_heur.jpg"),
        )
        # High heuristic, already VLM-verified
        store.insert_candidate(
            candidate_id="already_verified",
            frame_id="f1",
            camera_id="100",
            bbox=[0, 0, 50, 50],
            crop_width=50,
            crop_height=50,
            yolo_conf=0.9,
            heuristic_score=0.80,
            heuristic_details={},
            crop_path=str(tmp_path / "already_verified.jpg"),
        )
        store.update_candidate_vlm(
            candidate_id="already_verified",
            verdict="not_cybercab",
            confidence=0.95,
            payload={},
        )
        # High heuristic, unverified, unscored
        store.insert_candidate(
            candidate_id="unscored_hi",
            frame_id="f1",
            camera_id="100",
            bbox=[0, 0, 50, 50],
            crop_width=50,
            crop_height=50,
            yolo_conf=0.9,
            heuristic_score=0.65,
            heuristic_details={},
            crop_path=str(tmp_path / "unscored_hi.jpg"),
        )
        # High heuristic, unverified, Stage-2 scored LOW (0.10)
        store.insert_candidate(
            candidate_id="stage2_low",
            frame_id="f1",
            camera_id="100",
            bbox=[0, 0, 50, 50],
            crop_width=50,
            crop_height=50,
            yolo_conf=0.9,
            heuristic_score=0.70,
            heuristic_details={},
            crop_path=str(tmp_path / "stage2_low.jpg"),
            embedding_score=0.10,
        )
        # High heuristic, unverified, Stage-2 scored HIGH (0.85)
        store.insert_candidate(
            candidate_id="stage2_hi",
            frame_id="f1",
            camera_id="100",
            bbox=[0, 0, 50, 50],
            crop_width=50,
            crop_height=50,
            yolo_conf=0.9,
            heuristic_score=0.55,
            heuristic_details={},
            crop_path=str(tmp_path / "stage2_hi.jpg"),
            embedding_score=0.85,
        )

        unscored = store.get_unscored_candidates(
            limit=20, min_heuristic=0.32, unverified_only=True
        )
        assert [r["candidate_id"] for r in unscored] == ["unscored_hi"]

        top = store.get_top_candidates(
            limit=20,
            min_heuristic=0.32,
            unverified_only=True,
            min_embedding=0.25,
        )
        ids = [r["candidate_id"] for r in top]
        assert "stage2_low" not in ids
        assert "already_verified" not in ids
        assert "low_heur" not in ids
        assert ids == ["stage2_hi", "unscored_hi"]


def test_train_excludes_unidentifiable_and_isolates_extra_train(tmp_path: Path) -> None:
    records = []
    # 6 cameras x 2 samples (1 pos, 1 neg) = 12 labeled + 2 unidentifiable
    for i in range(6):
        pos_p = _make_crop(tmp_path / f"pos_{i}.jpg", (210, 180, 100))
        neg_p = _make_crop(tmp_path / f"neg_{i}.jpg", (30, 30, 200))
        unk_p = _make_crop(tmp_path / f"unk_{i}.jpg", (120, 120, 120))
        records.append({"camera_id": f"cam_{i}", "crop_path": str(pos_p), "human_label": "tesla_cybercab"})
        records.append({"camera_id": f"cam_{i}", "crop_path": str(neg_p), "human_label": "hard_negative"})
        if i < 2:
            records.append({"camera_id": f"cam_{i}", "crop_path": str(unk_p), "human_label": "unidentifiable"})

    seed_p = _make_crop(tmp_path / "seed_0.png", (200, 175, 110))
    extra = [{"camera_id": "seed_night", "crop_path": str(seed_p), "human_label": "tesla_cybercab"}]

    def _fake_encode(self, paths, batch_size=16):
        rows = []
        for p in paths:
            arr = np.asarray(Image.open(p).convert("RGB"), dtype=np.float32).mean(axis=(0, 1))
            norm = max(1e-6, float(np.linalg.norm(arr)))
            rows.append(arr / norm)
        return np.vstack(rows).astype(np.float32)

    out_model = tmp_path / "stage2_test.joblib"
    with patch("tesla_osint.embeddings.EmbeddingBackbone.encode_paths", _fake_encode):
        metrics = train_embedding_classifier(
            records,
            out_model,
            backbone_name="facebook/dinov2-small",
            extra_train_records=extra,
            seed=42,
        )

    assert metrics["excluded_count"] == 2
    assert metrics["extra_train_size"] == 1
    assert metrics["train_size"] + metrics["val_size"] + metrics["test_size"] == 13
    assert metrics["val_size"] + metrics["test_size"] == 4
    assert "threshold_sweep" in metrics
    assert 0.15 <= metrics["recommended_gate_threshold"] <= 0.50
    assert out_model.exists()


def test_compute_threshold_sweep_picks_highest_threshold_meeting_recall() -> None:
    y_true = [1, 1, 1, 1, 0, 0, 0, 0]
    y_scores = [0.28, 0.60, 0.80, 0.90, 0.05, 0.12, 0.22, 0.45]
    sweep, rec = compute_threshold_sweep(y_true, y_scores)
    assert rec == 0.25
    row_25 = next(r for r in sweep if r["threshold"] == 0.25)
    assert row_25["recall"] == 1.0
    assert row_25["negative_filter_rate"] == 0.75


def test_min_crop_dim_filters_small_crops(tmp_path: Path) -> None:
    db_path = tmp_path / "state.db"
    with StateStore(db_path) as store:
        store.insert_frame(
            frame_id="f1",
            camera_id="100",
            captured_at=1000.0,
            last_modified=None,
            sha256="s1",
            width=640,
            height=480,
            mean_luma=120.0,
            is_daytime=True,
            local_path=str(tmp_path / "f1.jpg"),
        )
        store.insert_candidate(
            candidate_id="tiny",
            frame_id="f1",
            camera_id="100",
            bbox=[0, 0, 48, 80],
            crop_width=48,
            crop_height=80,
            yolo_conf=0.9,
            heuristic_score=0.90,
            heuristic_details={},
            crop_path=str(tmp_path / "tiny.jpg"),
        )
        store.insert_candidate(
            candidate_id="ok_dim",
            frame_id="f1",
            camera_id="100",
            bbox=[0, 0, 56, 72],
            crop_width=56,
            crop_height=72,
            yolo_conf=0.9,
            heuristic_score=0.60,
            heuristic_details={},
            crop_path=str(tmp_path / "ok_dim.jpg"),
        )

        unscored = store.get_unscored_candidates(
            limit=20, min_heuristic=0.32, unverified_only=True, min_crop_dim=56
        )
        assert [r["candidate_id"] for r in unscored] == ["ok_dim"]

        top = store.get_top_candidates(
            limit=20, min_heuristic=0.32, unverified_only=True, min_crop_dim=56
        )
        assert [r["candidate_id"] for r in top] == ["ok_dim"]


def test_score_unscored_candidates_skips_corrupt_jpeg(tmp_path: Path) -> None:
    from tesla_osint.embeddings import score_unscored_candidates

    corrupt_p = tmp_path / "corrupt.jpg"
    corrupt_p.write_bytes(b"\xff\xd8\xfftruncated_garbage")
    valid_p = _make_crop(tmp_path / "valid.jpg", (200, 175, 110))

    class _FakeScorer:
        model_path = tmp_path / "fake.joblib"

        def score_paths(self, paths, batch_size=32):
            assert list(paths) == [valid_p]
            return [0.87]

    db_path = tmp_path / "state.db"
    with StateStore(db_path) as store:
        store.insert_frame(
            frame_id="f1",
            camera_id="159",
            captured_at=1000.0,
            last_modified=None,
            sha256="s1",
            width=640,
            height=480,
            mean_luma=120.0,
            is_daytime=True,
            local_path=str(tmp_path / "f1.jpg"),
        )
        store.insert_candidate(
            candidate_id="corrupt_c1",
            frame_id="f1",
            camera_id="159",
            bbox=[0, 0, 80, 80],
            crop_width=80,
            crop_height=80,
            yolo_conf=0.9,
            heuristic_score=0.90,
            heuristic_details={},
            crop_path=str(corrupt_p),
        )
        store.insert_candidate(
            candidate_id="valid_c1",
            frame_id="f1",
            camera_id="159",
            bbox=[0, 0, 80, 80],
            crop_width=80,
            crop_height=80,
            yolo_conf=0.9,
            heuristic_score=0.60,
            heuristic_details={},
            crop_path=str(valid_p),
        )
        scored = score_unscored_candidates(
            store,
            tmp_path / "fake.joblib",
            limit=10,
            min_heuristic=0.32,
            unverified_only=True,
            min_crop_dim=56,
            scorer=_FakeScorer(),  # type: ignore[arg-type]
        )
        assert scored == 1
        assert not corrupt_p.exists()
        c_row = store._conn.execute(
            "SELECT embedding_score, vlm_verdict FROM candidates WHERE candidate_id='corrupt_c1'"
        ).fetchone()
        assert c_row["embedding_score"] == 0.0
        assert c_row["vlm_verdict"] == "missing_asset"
        v_row = store._conn.execute(
            "SELECT embedding_score FROM candidates WHERE candidate_id='valid_c1'"
        ).fetchone()
        assert v_row["embedding_score"] == 0.87

