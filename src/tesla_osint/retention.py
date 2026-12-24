"""24-hour local raw frame retention sweeper with hit preservation and downsampling."""

from __future__ import annotations

import contextlib
import hashlib
import shutil
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

from tesla_osint.config import Settings
from tesla_osint.storage import StateStore, upload_batch_if_configured


def _should_keep_raw_sample(frame_id: str, rate: float) -> bool:
    """Deterministically sample frames for long-term raw archival."""
    if rate <= 0.0:
        return False
    if rate >= 1.0:
        return True
    digest = hashlib.blake2b(frame_id.encode("utf-8"), digest_size=4).digest()
    bucket = int.from_bytes(digest, "big") / 0x1_0000_0000
    return bucket < rate


def _prune_empty_dirs(root: Path) -> None:
    if not root.exists():
        return
    for d in sorted(root.rglob("*"), reverse=True):
        if d.is_dir():
            with contextlib.suppress(OSError):
                d.rmdir()


def sweep_raw_retention(
    settings: Settings,
    store: StateStore,
    *,
    retention_hours: float | None = None,
    downsample_rate: float | None = None,
    disk_high_water_pct: float | None = None,
    now_ts: float | None = None,
    batch_limit: int = 5000,
    disk_usage_fn: Callable[[Path], Any] = shutil.disk_usage,
) -> dict[str, int]:
    """Keep all raw frames for retention_hours locally, then archive hits + sample & prune."""
    hours = settings.raw_retention_hours if retention_hours is None else retention_hours
    rate = settings.raw_downsample_rate if downsample_rate is None else downsample_rate
    high_water = (
        settings.disk_high_water_pct if disk_high_water_pct is None else disk_high_water_pct
    )
    now = time.time() if now_ts is None else now_ts
    cutoff_ts = now - (hours * 3600.0)

    settings.ensure_dirs()
    summary = {
        "checked": 0,
        "archived_hits": 0,
        "archived_samples": 0,
        "pruned": 0,
        "emergency_pruned": 0,
    }

    rows = store.get_frames_older_than(cutoff_ts, limit=batch_limit)
    summary["checked"] = len(rows)

    hit_uploads: list[tuple[str, bytes | Path, str]] = []
    hit_meta: list[tuple[str, str, Path, str | None]] = []
    sample_uploads: list[tuple[str, bytes | Path, str]] = []
    sample_meta: list[tuple[str, str, Path]] = []

    for row in rows:
        frame_id = str(row["frame_id"])
        local_path = Path(str(row["local_path"]))
        existing_uri = row.get("gcs_uri")
        is_protected = bool(row.get("has_protected_candidate"))

        if is_protected:
            obj_path = f"hits/raw/{frame_id}.jpg"
            if settings.gcs_bucket and not existing_uri and local_path.exists():
                hit_uploads.append((obj_path, local_path, "image/jpeg"))
            hit_meta.append((frame_id, obj_path, local_path, str(existing_uri) if existing_uri else None))
            continue

        if _should_keep_raw_sample(frame_id, rate):
            try:
                rel = local_path.resolve().relative_to(settings.raw_dir.resolve()).as_posix()
                obj_path = f"raw_sampled/{rel}"
            except ValueError:
                obj_path = f"raw_sampled/{frame_id}.jpg"
            if settings.gcs_bucket and not existing_uri and local_path.exists():
                sample_uploads.append((obj_path, local_path, "image/jpeg"))
            sample_meta.append((frame_id, obj_path, local_path))
            continue

        local_path.unlink(missing_ok=True)
        store.mark_frame_retention(frame_id, "pruned")
        summary["pruned"] += 1

    hit_uris = (
        upload_batch_if_configured(
            settings.gcs_bucket,
            hit_uploads,
            max_workers=settings.gcs_upload_workers,
        )
        if hit_uploads
        else {}
    )
    for frame_id, obj_path, local_path, existing_uri in hit_meta:
        uploaded_uri = hit_uris.get(obj_path) or existing_uri
        if settings.gcs_bucket:
            if uploaded_uri or not local_path.exists():
                local_path.unlink(missing_ok=True)
                store.mark_frame_retention(frame_id, "archived_hit", gcs_uri=uploaded_uri)
                summary["archived_hits"] += 1
        else:
            store.mark_frame_retention(frame_id, "archived_hit")
            summary["archived_hits"] += 1

    sample_uris = (
        upload_batch_if_configured(
            settings.gcs_bucket,
            sample_uploads,
            max_workers=settings.gcs_upload_workers,
        )
        if sample_uploads
        else {}
    )
    for frame_id, obj_path, local_path in sample_meta:
        uploaded_uri = sample_uris.get(obj_path)
        if settings.gcs_bucket:
            if uploaded_uri or not local_path.exists():
                local_path.unlink(missing_ok=True)
                store.mark_frame_retention(frame_id, "archived_sample", gcs_uri=uploaded_uri)
                summary["archived_samples"] += 1
        else:
            store.mark_frame_retention(frame_id, "archived_sample")
            summary["archived_samples"] += 1

    # Emergency disk high-water-mark guard: prune oldest unprotected frames until below threshold
    if high_water < 100.0:
        while True:
            usage = disk_usage_fn(settings.raw_dir)
            pct = (usage.used / usage.total * 100.0) if usage.total > 0 else 0.0
            if pct < high_water:
                break
            oldest = store.get_oldest_unprotected_local_frames(limit=250)
            if not oldest:
                break
            for row in oldest:
                Path(str(row["local_path"])).unlink(missing_ok=True)
                store.mark_frame_retention(str(row["frame_id"]), "pruned")
                summary["emergency_pruned"] += 1

    _prune_empty_dirs(settings.raw_dir)
    return summary


def sweep_candidate_assets(
    settings: Settings,
    store: StateStore,
    *,
    retention_hours: float | None = None,
    min_heuristic: float | None = None,
    min_embedding: float | None = None,
    min_crop_dim: int | None = None,
    now_ts: float | None = None,
    batch_limit: int = 5000,
) -> dict[str, int]:
    """Prune local crop/context JPEGs for old below-gate, rejected, or unidentifiable crops."""
    hours = (
        settings.candidate_asset_retention_hours
        if retention_hours is None
        else retention_hours
    )
    h_thr = settings.verify_min_heuristic if min_heuristic is None else min_heuristic
    e_thr = settings.verify_min_embedding if min_embedding is None else min_embedding
    dim_thr = settings.confirm_min_crop_dim if min_crop_dim is None else min_crop_dim
    now = time.time() if now_ts is None else now_ts
    cutoff_ts = now - (hours * 3600.0)

    rows = store.get_prunable_candidate_assets(
        cutoff_ts,
        min_heuristic=h_thr,
        min_embedding=e_thr,
        min_crop_dim=dim_thr,
        limit=batch_limit,
    )
    pruned_files = 0
    for row in rows:
        for key in ("crop_path", "context_path"):
            p_str = row.get(key)
            if not p_str:
                continue
            p = Path(str(p_str))
            if p.exists():
                p.unlink(missing_ok=True)
                pruned_files += 1

    return {"candidate_assets_checked": len(rows), "candidate_assets_pruned": pruned_files}
