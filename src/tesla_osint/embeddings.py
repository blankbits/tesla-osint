"""Stage-2 vision embedding classifier (SigLIP2 / DINOv2) with camera-grouped splits."""

from __future__ import annotations

import random
from collections.abc import Sequence
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image


@dataclass(slots=True)
class EvaluationMetrics:
    precision: float
    recall: float
    pr_auc: float
    false_positives: int
    total_samples: int
    fp_per_10k: float
    threshold: float


def build_camera_grouped_splits(
    records: Sequence[dict[str, Any]],
    *,
    val_frac: float = 0.15,
    test_frac: float = 0.15,
    seed: int = 42,
    camera_key: str = "camera_id",
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    """Partition records strictly by camera_id so zero intersections leak across splits."""
    if val_frac < 0 or test_frac < 0 or (val_frac + test_frac) >= 1.0:
        raise ValueError("val_frac and test_frac must be >= 0 and sum to < 1.0")

    grouped: dict[str, list[dict[str, Any]]] = {}
    for rec in records:
        cam_id = str(rec[camera_key])
        grouped.setdefault(cam_id, []).append(rec)

    cam_ids = sorted(grouped.keys())
    rng = random.Random(seed)
    rng.shuffle(cam_ids)

    n = len(cam_ids)
    n_test = max(1, int(round(n * test_frac))) if (n >= 3 and test_frac > 0) else 0
    n_val = max(1, int(round(n * val_frac))) if (n >= 3 and val_frac > 0) else 0
    while n_test + n_val >= n and n_val > 0:
        n_val -= 1

    test_cams = set(cam_ids[:n_test])
    val_cams = set(cam_ids[n_test : n_test + n_val])
    train_cams = set(cam_ids[n_test + n_val :])

    train = [r for c in sorted(train_cams) for r in grouped[c]]
    val = [r for c in sorted(val_cams) for r in grouped[c]]
    test = [r for c in sorted(test_cams) for r in grouped[c]]
    return train, val, test


def compute_metrics(
    y_true: Sequence[int],
    y_scores: Sequence[float],
    threshold: float = 0.5,
) -> EvaluationMetrics:
    """Compute Precision, Recall, PR-AUC, and False Positives per 10,000 samples."""
    from sklearn.metrics import average_precision_score, precision_score, recall_score

    yt = np.asarray(y_true, dtype=np.int32)
    ys = np.asarray(y_scores, dtype=np.float32)
    preds = (ys >= threshold).astype(np.int32)

    fp = int(np.sum((preds == 1) & (yt == 0)))
    total = int(yt.size)
    fp_per_10k = (fp / total * 10_000.0) if total > 0 else 0.0
    prec = float(precision_score(yt, preds, zero_division=0))
    rec = float(recall_score(yt, preds, zero_division=0))
    pr_auc = float(average_precision_score(yt, ys)) if (yt.size > 0 and yt.min() != yt.max()) else 0.0

    return EvaluationMetrics(
        precision=round(prec, 4),
        recall=round(rec, 4),
        pr_auc=round(pr_auc, 4),
        false_positives=fp,
        total_samples=total,
        fp_per_10k=round(fp_per_10k, 2),
        threshold=threshold,
    )


def compute_threshold_sweep(
    y_true: Sequence[int],
    y_scores: Sequence[float],
    thresholds: Sequence[float] = (0.10, 0.15, 0.20, 0.25, 0.30, 0.35, 0.40, 0.45, 0.50),
) -> tuple[list[dict[str, Any]], float]:
    """Evaluate gating thresholds on held-out samples and pick the highest threshold with recall >= 0.95."""
    yt = np.asarray(y_true, dtype=np.int32)
    ys = np.asarray(y_scores, dtype=np.float32)
    n_pos = int(np.sum(yt == 1))
    n_neg = int(np.sum(yt == 0))

    sweep: list[dict[str, Any]] = []
    recommended: float | None = None
    for thr in thresholds:
        preds = (ys >= thr).astype(np.int32)
        tp = int(np.sum((preds == 1) & (yt == 1)))
        fp = int(np.sum((preds == 1) & (yt == 0)))
        fn = int(np.sum((preds == 0) & (yt == 1)))
        tn = int(np.sum((preds == 0) & (yt == 0)))
        prec = tp / (tp + fp) if (tp + fp) > 0 else 0.0
        rec = tp / n_pos if n_pos > 0 else 0.0
        neg_filter_rate = tn / n_neg if n_neg > 0 else 0.0
        sweep.append(
            {
                "threshold": round(float(thr), 2),
                "precision": round(prec, 4),
                "recall": round(rec, 4),
                "negative_filter_rate": round(neg_filter_rate, 4),
                "false_positives": fp,
                "false_negatives": fn,
            }
        )
        if 0.15 <= thr <= 0.50 and rec >= 0.95:
            recommended = round(float(thr), 2)

    return sweep, (recommended if recommended is not None else 0.20)


class EmbeddingBackbone:
    """Lazy-loaded frozen vision encoder (DINOv2 or SigLIP2 via transformers)."""

    def __init__(self, model_name: str = "google/siglip2-base-patch16-224") -> None:
        self.model_name = model_name
        self._processor: Any = None
        self._model: Any = None
        self._device: str = "cpu"

    def _load(self) -> None:
        if self._model is not None:
            return
        import torch
        from transformers import AutoImageProcessor, AutoModel

        self._device = "cuda" if torch.cuda.is_available() else "cpu"
        self._processor = AutoImageProcessor.from_pretrained(self.model_name)
        self._model = AutoModel.from_pretrained(self.model_name).to(self._device)
        self._model.eval()

    def encode_paths(self, paths: Sequence[Path], batch_size: int = 16) -> np.ndarray:
        """Compute L2-normalized image embeddings for a sequence of crop paths."""
        import torch

        self._load()
        assert self._processor is not None and self._model is not None
        feats: list[np.ndarray] = []

        for i in range(0, len(paths), batch_size):
            batch_imgs = [Image.open(p).convert("RGB") for p in paths[i : i + batch_size]]
            inputs = self._processor(images=batch_imgs, return_tensors="pt").to(self._device)
            with torch.no_grad():
                if hasattr(self._model, "get_image_features"):
                    emb = self._model.get_image_features(**inputs)
                else:
                    outputs = self._model(**inputs)
                    emb = outputs.last_hidden_state[:, 0, :]
                emb = emb / emb.norm(dim=-1, keepdim=True).clamp(min=1e-6)
                feats.append(emb.cpu().numpy().astype(np.float32))
            for im in batch_imgs:
                im.close()

        return np.vstack(feats) if feats else np.empty((0, 0), dtype=np.float32)


def train_embedding_classifier(
    records: Sequence[dict[str, Any]],
    output_path: Path,
    *,
    backbone_name: str = "google/siglip2-base-patch16-224",
    positive_label: str = "tesla_cybercab",
    exclude_labels: Sequence[str] = ("unidentifiable",),
    extra_train_records: Sequence[dict[str, Any]] = (),
    seed: int = 42,
    c_reg: float = 10.0,
    calibrate: bool = False,
    refit_all: bool = False,
) -> dict[str, Any]:
    """Train a balanced LogisticRegression head on frozen embeddings."""
    import joblib
    from sklearn.calibration import CalibratedClassifierCV
    from sklearn.linear_model import LogisticRegression

    excluded = {str(lbl).strip() for lbl in exclude_labels}
    filtered = [
        r
        for r in records
        if str(r.get("human_label") or "").strip() not in excluded
        and r.get("crop_path")
        and Path(str(r["crop_path"])).exists()
    ]
    train_recs, val_recs, test_recs = build_camera_grouped_splits(filtered, seed=seed)

    # Extra seed records are strictly appended to train only so val/test stay uncontaminated
    extra_valid = [
        r
        for r in extra_train_records
        if str(r.get("human_label") or "").strip() not in excluded
        and r.get("crop_path")
        and Path(str(r["crop_path"])).exists()
    ]
    train_recs.extend(extra_valid)

    backbone = EmbeddingBackbone(model_name=backbone_name)

    def _xy(subset: Sequence[dict[str, Any]]) -> tuple[np.ndarray, np.ndarray]:
        paths = [Path(str(r["crop_path"])) for r in subset]
        y = np.asarray(
            [1 if r["human_label"] == positive_label else 0 for r in subset],
            dtype=np.int32,
        )
        x = backbone.encode_paths(paths)
        return x, y

    def _make_clf(y_fit: np.ndarray) -> Any:
        base_clf = LogisticRegression(
            class_weight="balanced",
            C=c_reg,
            max_iter=1000,
            random_state=seed,
        )
        if calibrate and len(np.unique(y_fit)) >= 2 and np.bincount(y_fit).min() >= 3:
            return CalibratedClassifierCV(base_clf, method="sigmoid", cv=3)
        return base_clf

    x_train, y_train = _xy(train_recs)
    clf = _make_clf(y_train)
    clf.fit(x_train, y_train)

    metrics_out: dict[str, Any] = {
        "backbone": backbone_name,
        "c_reg": c_reg,
        "calibrate": calibrate,
        "train_size": len(train_recs),
        "extra_train_size": len(extra_valid),
        "excluded_count": len(records) - len(filtered),
        "val_size": len(val_recs),
        "test_size": len(test_recs),
    }

    heldout_y: list[int] = []
    heldout_probs: list[float] = []
    x_parts = [x_train]
    y_parts = [y_train]
    if val_recs:
        x_val, y_val = _xy(val_recs)
        val_probs = clf.predict_proba(x_val)[:, 1]
        metrics_out["val"] = asdict(compute_metrics(y_val.tolist(), val_probs.tolist()))
        heldout_y.extend(y_val.tolist())
        heldout_probs.extend(val_probs.tolist())
        x_parts.append(x_val)
        y_parts.append(y_val)
    if test_recs:
        x_test, y_test = _xy(test_recs)
        test_probs = clf.predict_proba(x_test)[:, 1]
        metrics_out["test"] = asdict(compute_metrics(y_test.tolist(), test_probs.tolist()))
        heldout_y.extend(y_test.tolist())
        heldout_probs.extend(test_probs.tolist())
        x_parts.append(x_test)
        y_parts.append(y_test)

    recommended_gate_threshold = 0.20
    if heldout_y:
        metrics_out["heldout_combined"] = asdict(compute_metrics(heldout_y, heldout_probs))
        sweep, recommended_gate_threshold = compute_threshold_sweep(heldout_y, heldout_probs)
        metrics_out["threshold_sweep"] = sweep
    metrics_out["recommended_gate_threshold"] = recommended_gate_threshold

    if refit_all:
        x_all = np.vstack(x_parts)
        y_all = np.concatenate(y_parts)
        clf = _make_clf(y_all)
        clf.fit(x_all, y_all)
        metrics_out["refit_all"] = True
        metrics_out["final_train_size"] = int(y_all.size)

    output_path.parent.mkdir(parents=True, exist_ok=True)
    joblib.dump(
        {
            "backbone": backbone_name,
            "classifier": clf,
            "metrics": metrics_out,
            "recommended_gate_threshold": recommended_gate_threshold,
        },
        output_path,
    )
    return metrics_out


class Stage2Scorer:
    """Lazy-loaded Stage-2 embedding classifier for scoring candidate crops."""

    def __init__(self, model_path: Path) -> None:
        self.model_path = model_path
        self._backbone: EmbeddingBackbone | None = None
        self._classifier: Any = None
        self._recommended_threshold: float | None = None

    def _load(self) -> None:
        if self._classifier is not None and self._backbone is not None:
            return
        import joblib

        bundle = joblib.load(self.model_path)
        self._backbone = EmbeddingBackbone(model_name=str(bundle["backbone"]))
        self._classifier = bundle["classifier"]
        rec = bundle.get("recommended_gate_threshold")
        self._recommended_threshold = float(rec) if rec is not None else None

    @property
    def recommended_threshold(self) -> float | None:
        self._load()
        return self._recommended_threshold

    def score_paths(self, paths: Sequence[Path], batch_size: int = 32) -> list[float]:
        """Return positive-class probability scores for each crop path."""
        if not paths:
            return []
        self._load()
        assert self._backbone is not None and self._classifier is not None
        x = self._backbone.encode_paths(paths, batch_size=batch_size)
        if x.size == 0:
            return []
        probs = self._classifier.predict_proba(x)[:, 1]
        return [round(float(p), 4) for p in probs]


def is_valid_image(path: Path) -> bool:
    """Return True if path exists, is non-empty, and decodes cleanly with Pillow."""
    try:
        if not path.exists() or path.stat().st_size == 0:
            return False
        with Image.open(path) as im:
            im.load()
        return True
    except Exception:
        return False


def score_unscored_candidates(
    store: Any,
    model_path: Path,
    *,
    limit: int = 200,
    min_heuristic: float = 0.0,
    unverified_only: bool = False,
    min_crop_dim: int | None = None,
    gcs_bucket: str | None = None,
    batch_size: int = 32,
    max_workers: int = 12,
    scorer: Stage2Scorer | None = None,
) -> int:
    """Score up to `limit` candidates lacking embedding_score using a trained Stage-2 model."""
    rows = store.get_unscored_candidates(
        limit=limit,
        min_heuristic=min_heuristic,
        unverified_only=unverified_only,
        min_crop_dim=min_crop_dim,
    )
    if not rows:
        return 0

    if gcs_bucket:
        from tesla_osint.storage import download_batch_if_configured

        missing: list[tuple[str, Path]] = []
        for r in rows:
            crop_p = Path(str(r["crop_path"]))
            if not is_valid_image(crop_p):
                if crop_p.exists():
                    crop_p.unlink(missing_ok=True)
                missing.append((f"crops/{r['candidate_id']}.jpg", crop_p))
        if missing:
            download_batch_if_configured(gcs_bucket, missing, max_workers=max_workers)

    valid: list[tuple[str, Path]] = []
    for r in rows:
        cid = str(r["candidate_id"])
        crop_p = Path(str(r["crop_path"]))
        if is_valid_image(crop_p):
            valid.append((cid, crop_p))
        else:
            crop_p.unlink(missing_ok=True)
            store.update_candidate_embedding_score(cid, 0.0)
            if hasattr(store, "update_candidate_vlm"):
                store.update_candidate_vlm(
                    candidate_id=cid,
                    verdict="missing_asset",
                    confidence=0.0,
                    payload={"error": "crop_corrupt_or_missing"},
                )

    if not valid:
        return 0
    active_scorer = scorer or Stage2Scorer(model_path)
    scores = active_scorer.score_paths([p for _, p in valid], batch_size=batch_size)
    for (cid, _), score in zip(valid, scores, strict=False):
        store.update_candidate_embedding_score(cid, score)
    return len(scores)
