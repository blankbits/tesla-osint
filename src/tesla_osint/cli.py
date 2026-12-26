"""Typer CLI for tesla-osint ingestion, detection, verification, training, and review."""

from __future__ import annotations

import asyncio
import json
import signal
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal

import typer
from rich.console import Console
from rich.table import Table

from tesla_osint.catalog import (
    CameraRecord,
    fetch_catalog,
    filter_cameras,
    load_catalog,
    save_catalog,
)
from tesla_osint.config import GEOFENCES, Settings
from tesla_osint.detector import VehicleDetector, process_unprocessed_frames
from tesla_osint.embeddings import (
    Stage2Scorer,
    score_unscored_candidates,
    train_embedding_classifier,
)
from tesla_osint.poller import PollStats, SlidingWindowRateLimiter, poll_once
from tesla_osint.retention import sweep_candidate_assets, sweep_raw_retention
from tesla_osint.review import (
    generate_active_learning_html,
    generate_review_html,
    select_active_learning_candidates,
)
from tesla_osint.storage import (
    StateStore,
    download_file_if_configured,
    mirror_protected_hits_in_gcs,
    sync_labels_from_gcs,
    upload_file_if_configured,
)
from tesla_osint.synthetic import generate_synthetic_dataset
from tesla_osint.verifier import (
    SYSTEM_PROMPT,
    backfill_plate_boxes,
    get_gemini_cache_status,
    regate_unlabeled_hits,
    run_verification_batch,
)

app = typer.Typer(
    name="tesla-osint",
    help="Rate-limit-compliant City of Austin CCTV ingestion & Cybercab detection cascade.",
    no_args_is_help=True,
)
console = Console()


def _load_or_sync_catalog(settings: Settings, force_refresh: bool = False) -> list:
    if not force_refresh and settings.catalog_path.exists():
        cameras, age_h = load_catalog(settings.catalog_path)
        if age_h <= settings.catalog_max_age_hours and cameras:
            return cameras
    cameras = asyncio.run(fetch_catalog(settings, status="TURNED_ON"))
    save_catalog(cameras, settings.catalog_path)
    return cameras


@app.command("sync-catalog")
def sync_catalog_cmd(
    all_statuses: bool = typer.Option(
        False, "--all-statuses", help="Include non-TURNED_ON camera records."
    ),
) -> None:
    """Sync active traffic cameras from City of Austin Open Data (b4k4-adkb)."""
    settings = Settings()
    settings.ensure_dirs()
    status = None if all_statuses else "TURNED_ON"
    cameras = asyncio.run(fetch_catalog(settings, status=status))
    save_catalog(cameras, settings.catalog_path)

    table = Table(title="Austin Traffic Camera Catalog")
    table.add_column("Metric", style="cyan")
    table.add_column("Value", style="green")
    table.add_row("Saved to", str(settings.catalog_path))
    table.add_row("Total cameras fetched", str(len(cameras)))
    for name in sorted(GEOFENCES):
        subset = filter_cameras(cameras, geofence=name, status=None)
        table.add_row(f"Geofence: {name}", str(len(subset)))
    console.print(table)


@app.command("poll")
def poll_cmd(
    geofence: str | None = typer.Option(
        "downtown_core",
        "--geofence",
        help=f"Geofence preset ({', '.join(sorted(GEOFENCES))}).",
    ),
    max_cameras: int | None = typer.Option(
        None, "--max-cameras", help="Limit to N cameras closest to downtown."
    ),
    cycles: int = typer.Option(1, "--cycles", min=1, help="Number of 5-minute poll cycles."),
    interval_sec: int = typer.Option(
        300, "--interval-sec", min=30, help="Seconds between poll cycles."
    ),
    refresh_catalog: bool = typer.Option(False, "--refresh-catalog"),
) -> None:
    """Politely poll Austin CCTV snapshots with ETag/Expires, dedup, and rate limits."""
    settings = Settings()
    settings.ensure_dirs()
    cameras = _load_or_sync_catalog(settings, force_refresh=refresh_catalog)
    selected = filter_cameras(cameras, geofence=geofence, limit=max_cameras)

    if not selected:
        console.print("[yellow]No cameras matched the filter.[/yellow]")
        raise typer.Exit(code=1)

    with StateStore(settings.db_path) as store:
        for cycle_idx in range(1, cycles + 1):
            stats = asyncio.run(poll_once(selected, settings, store))
            table = Table(title=f"Poll Cycle {cycle_idx}/{cycles} ({geofence or 'all'})")
            table.add_column("Metric", style="cyan")
            table.add_column("Count", style="green")
            table.add_row("Selected cameras", str(stats.total_cameras))
            table.add_row("HTTP requests sent", str(stats.requested))
            table.add_row("Saved new frames", str(stats.saved))
            table.add_row("Skipped (unexpired)", str(stats.skipped_unexpired))
            table.add_row("304 Not Modified", str(stats.not_modified))
            table.add_row("Unchanged SHA-256", str(stats.unchanged_hash))
            table.add_row("Placeholders filtered", str(stats.placeholders_filtered))
            table.add_row("Invalid images", str(stats.invalid_images))
            table.add_row("Errors", str(stats.errors))
            table.add_row("Rate limited (429)", str(stats.rate_limited))
            table.add_row("Circuit breaker tripped", str(stats.circuit_breaker_tripped))
            table.add_row("Day / Night", f"{stats.daytime_frames} / {stats.night_frames}")
            table.add_row("Resolutions", json.dumps(stats.resolutions))
            table.add_row("Known placeholder hashes", str(store.count_placeholders()))
            console.print(table)

            if stats.circuit_breaker_tripped:
                console.print(
                    "[red]Circuit breaker tripped; stopping early to protect upstream.[/red]"
                )
                break
            if cycle_idx < cycles:
                asyncio.run(asyncio.sleep(interval_sec))


@app.command("detect")
def detect_cmd(
    max_frames: int = typer.Option(100, "--max-frames", min=1),
    min_heuristic: float = typer.Option(0.0, "--min-heuristic", min=0.0, max=1.0),
    neg_sample_rate: float = typer.Option(0.0, "--neg-sample-rate", min=0.0, max=1.0),
    tiled: bool = typer.Option(False, "--tiled", help="Run extra 2x2 overlapping tiled pass."),
    weights: str | None = typer.Option(None, "--weights", help="Override YOLO weights path."),
) -> None:
    """Run Stage-1 vehicle detector, padded cropping, SoM context, and gold heuristic scorer."""
    settings = Settings()
    settings.ensure_dirs()
    with StateStore(settings.db_path) as store:
        summary = process_unprocessed_frames(
            settings,
            store,
            max_frames=max_frames,
            min_heuristic_to_save=min_heuristic,
            neg_sample_rate=neg_sample_rate,
            tiled=tiled,
            weights=weights,
        )
        top = store.get_top_candidates(limit=5)

    console.print(f"[green]Detection summary:[/green] {json.dumps(summary)}")
    if top:
        table = Table(title="Top 5 Candidates (by Heuristic/Embedding Score)")
        table.add_column("Candidate ID", style="cyan")
        table.add_column("Cam")
        table.add_column("Crop")
        table.add_column("YOLO Conf")
        table.add_column("Heuristic", style="yellow")
        table.add_column("Day?")
        for row in top:
            table.add_row(
                row["candidate_id"],
                row["camera_id"],
                f"{row['crop_width']}x{row['crop_height']}",
                f"{row['yolo_conf']:.2f}",
                f"{row['heuristic_score']:.3f}",
                "yes" if row["is_daytime"] else "no",
            )
        console.print(table)


@app.command("verify")
def verify_cmd(
    provider: Literal["gemini", "anthropic", "dry-run"] = typer.Option(
        "dry-run", "--provider", help="Stage-3 VLM provider."
    ),
    limit: int = typer.Option(5, "--limit", min=1),
    min_heuristic: float = typer.Option(0.0, "--min-heuristic", min=0.0, max=1.0),
    min_embedding: float | None = typer.Option(None, "--min-embedding", min=0.0, max=1.0),
    model: str | None = typer.Option(None, "--model", help="Override VLM model ID."),
    exemplar_dir: Path | None = typer.Option(None, "--exemplar-dir"),
) -> None:
    """Run Stage-3 dual-image VLM verification on top candidates."""
    settings = Settings()
    with StateStore(settings.db_path) as store:
        results = run_verification_batch(
            settings,
            store,
            provider=provider,
            limit=limit,
            min_heuristic=min_heuristic,
            min_embedding=min_embedding,
            model=model,
            exemplar_dir=exemplar_dir,
        )
    console.print_json(data=results)


@app.command("train-classifier")
def train_classifier_cmd(
    output: Path = typer.Option(Path("data/stage2_classifier.joblib"), "--output"),
    backbone: str = typer.Option("google/siglip2-base-patch16-224", "--backbone"),
) -> None:
    """Train a Stage-2 embedding classifier from human-labeled candidates."""
    settings = Settings()
    with StateStore(settings.db_path) as store:
        labeled = store.get_labeled_candidates()
    if len(labeled) < 10:
        console.print(
            f"[yellow]Need at least 10 labeled candidates in state.db (found {len(labeled)}).[/yellow]"
        )
        raise typer.Exit(code=1)
    metrics = train_embedding_classifier(labeled, output, backbone_name=backbone)
    console.print_json(data=metrics)


@app.command("synth-generate")
def synth_generate_cmd(
    bg_dir: Path = typer.Option(Path("data/raw"), "--bg-dir"),
    cutouts_dir: Path = typer.Option(Path("assets/renders"), "--cutouts-dir"),
    output_dir: Path = typer.Option(Path("data/synthetic"), "--output-dir"),
    num_samples: int = typer.Option(50, "--num-samples", min=1),
    class_id: int = typer.Option(0, "--class-id", min=0),
) -> None:
    """Composite RGBA Blender renders onto real Austin CCTV frames."""
    bg_paths = sorted(bg_dir.rglob("*.jpg"))
    cut_paths = sorted(cutouts_dir.rglob("*.png"))
    summary = generate_synthetic_dataset(
        bg_paths, cut_paths, output_dir, num_samples=num_samples, class_id=class_id
    )
    console.print(f"[green]Synthetic generation complete:[/green] {json.dumps(summary)}")


@app.command("review")
def review_cmd(
    limit: int = typer.Option(50, "--limit", min=1),
    min_heuristic: float = typer.Option(0.0, "--min-heuristic", min=0.0, max=1.0),
    output: Path | None = typer.Option(None, "--output"),
    from_gcs: bool = typer.Option(
        False, "--from-gcs", help="Pull latest state.db and catalog.json from GCS first."
    ),
) -> None:
    """Generate a self-contained interactive HTML labeling gallery of top candidates."""
    settings = Settings()
    settings.ensure_dirs()
    if from_gcs:
        download_file_if_configured(settings.gcs_bucket, "state/state.db", settings.db_path)
        download_file_if_configured(
            settings.gcs_bucket, "state/catalog.json", settings.catalog_path
        )
    cameras = []
    if settings.catalog_path.exists():
        cameras, _ = load_catalog(settings.catalog_path)
    out_path = output or settings.review_path
    with StateStore(settings.db_path) as store:
        count = generate_review_html(
            store,
            out_path,
            cameras=cameras,
            limit=limit,
            min_heuristic=min_heuristic,
            gcs_bucket=settings.gcs_bucket if from_gcs else None,
        )
    console.print(f"[green]Wrote {count} candidates to {out_path}[/green]")


@app.command("status")
def status_cmd(
    from_gcs: bool = typer.Option(
        False, "--from-gcs", help="Pull latest state.db from GCS before reporting."
    ),
    as_json: bool = typer.Option(False, "--json", help="Emit JSON instead of tables."),
) -> None:
    """Show dataset collection progress, VLM verdicts, human labels, and top hits."""
    settings = Settings()
    settings.ensure_dirs()
    if from_gcs:
        download_file_if_configured(settings.gcs_bucket, "state/state.db", settings.db_path)

    if not settings.db_path.exists():
        console.print(f"[yellow]No state database found at {settings.db_path}[/yellow]")
        raise typer.Exit(code=1)

    with StateStore(settings.db_path) as store:
        summary = store.get_stats_summary()

    if as_json:
        console.print_json(data=summary)
        return

    table = Table(title="tesla-osint Dataset Status")
    table.add_column("Metric", style="cyan")
    table.add_column("Value", style="green")
    frames = summary["frames"]
    table.add_row("Total frames", str(frames["total"]))
    table.add_row("Day / Night frames", f"{frames['daytime']} / {frames['night']}")
    table.add_row("Distinct cameras", str(frames["distinct_cameras"]))
    table.add_row("Known placeholder hashes", str(summary["known_placeholders"]))
    table.add_row("Candidates saved", str(summary["candidates_total"]))
    table.add_row("VLM verdicts", json.dumps(summary["vlm_verdicts"]))
    table.add_row("Human labels", json.dumps(summary["human_labels"]))
    console.print(table)

    hits = summary["recent_hits"]
    if hits:
        ht = Table(title="Recent VLM Hits")
        ht.add_column("Candidate ID", style="cyan")
        ht.add_column("Cam")
        ht.add_column("Verdict", style="yellow")
        ht.add_column("Conf")
        ht.add_column("Heuristic")
        ht.add_column("Human Label")
        for h in hits:
            ht.add_row(
                h["candidate_id"],
                h["camera_id"],
                str(h["vlm_verdict"]),
                f"{float(h['vlm_confidence'] or 0.0):.2f}",
                f"{float(h['heuristic_score']):.3f}",
                str(h.get("human_label") or "—"),
            )
        console.print(ht)


@app.command("import-labels")
def import_labels_cmd(
    labels_file: Path = typer.Argument(..., exists=True, readable=True),
    push_gcs: bool = typer.Option(
        False, "--push-gcs/--no-push-gcs", help="Upload updated state.db to GCS."
    ),
) -> None:
    """Import a {candidate_id: label} JSON exported from review.html into state.db."""
    settings = Settings()
    raw = json.loads(labels_file.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        console.print("[red]Expected a JSON object mapping candidate_id -> label.[/red]")
        raise typer.Exit(code=1)

    with StateStore(settings.db_path) as store:
        updated = store.update_candidate_human_labels(raw)
        summary = store.get_stats_summary()
        if push_gcs:
            store.checkpoint()

    if push_gcs:
        upload_file_if_configured(
            settings.gcs_bucket,
            "state/state.db",
            settings.db_path,
            content_type="application/x-sqlite3",
        )
    console.print(f"[green]Updated {updated} candidate labels.[/green]")
    console.print(f"Human label counts: {json.dumps(summary['human_labels'])}")


@app.command("prune-raw")
def prune_raw_cmd(
    retention_hours: float | None = typer.Option(None, "--retention-hours", min=1.0),
    downsample_rate: float | None = typer.Option(None, "--downsample-rate", min=0.0, max=1.0),
    disk_high_water_pct: float | None = typer.Option(
        None, "--disk-high-water-pct", min=50.0, max=98.0
    ),
) -> None:
    """Keep all raw frames newer than retention_hours, then archive hits + downsample & prune."""
    settings = Settings()
    settings.ensure_dirs()
    with StateStore(settings.db_path) as store:
        summary = sweep_raw_retention(
            settings,
            store,
            retention_hours=retention_hours,
            downsample_rate=downsample_rate,
            disk_high_water_pct=disk_high_water_pct,
        )
    console.print_json(data=summary)


@app.command("regate-hits")
def regate_hits_cmd() -> None:
    """Re-apply the strict confirmation gate to existing unlabeled confirmed_cybercab hits."""
    settings = Settings()
    with StateStore(settings.db_path) as store:
        summary = regate_unlabeled_hits(store, settings)
    console.print_json(data=summary)


@app.command("backfill-plates")
def backfill_plates_cmd(
    limit: int = typer.Option(500, "--limit", min=1, max=5000),
) -> None:
    """Backfill tight Gemini-localized plate_boxes onto existing confirmed Cybercab sightings."""
    settings = Settings()
    with StateStore(settings.db_path) as store:
        summary = backfill_plate_boxes(store, settings, limit=limit)
    console.print_json(data=summary)


@app.command("review-active")
def review_active_cmd(
    output: Path = typer.Option(Path("data/review_batch2_active.html"), "--output"),
    night_limit: int = typer.Option(40, "--night-limit", min=0),
    borderline_limit: int = typer.Option(24, "--borderline-limit", min=0),
    qbc_limit: int = typer.Option(16, "--qbc-limit", min=0),
    hard_neg_limit: int = typer.Option(10, "--hard-neg-limit", min=0),
    stage2_model: Path | None = typer.Option(None, "--stage2-model"),
) -> None:
    """Generate a self-contained active-learning + evening HTML labeling gallery."""
    settings = Settings()
    settings.ensure_dirs()
    cameras = []
    if settings.catalog_path.exists():
        cameras, _ = load_catalog(settings.catalog_path)
    with StateStore(settings.db_path) as store:
        if stage2_model and stage2_model.exists():
            score_unscored_candidates(store, stage2_model, limit=250)
        selected = select_active_learning_candidates(
            store,
            night_limit=night_limit,
            borderline_limit=borderline_limit,
            qbc_limit=qbc_limit,
            hard_neg_limit=hard_neg_limit,
        )
        summary = generate_active_learning_html(
            store,
            output,
            cameras=cameras,
            candidates=selected,
            gcs_bucket=settings.gcs_bucket,
        )
    console.print_json(data={"output": str(output), "total": summary["total"], "buckets": summary["buckets"]})


@app.command("run-cycle")
def run_cycle_cmd(
    geofence: str | None = typer.Option(
        "downtown_core",
        "--geofence",
        help=f"Geofence preset ({', '.join(sorted(GEOFENCES))}).",
    ),
    max_cameras: int | None = typer.Option(
        210, "--max-cameras", help="Limit to N cameras closest to downtown."
    ),
    detect: bool = typer.Option(
        True, "--detect/--no-detect", help="Run Stage-1 YOLO cropper after polling."
    ),
    min_heuristic: float = typer.Option(0.18, "--min-heuristic", min=0.0, max=1.0),
    neg_sample_rate: float = typer.Option(0.02, "--neg-sample-rate", min=0.0, max=1.0),
    verify: bool = typer.Option(
        True, "--verify/--no-verify", help="Run Stage-3 VLM screening on top unverified hits."
    ),
    verify_provider: Literal["gemini", "anthropic", "dry-run"] = typer.Option(
        "gemini", "--verify-provider"
    ),
    verify_min_heuristic: float = typer.Option(0.32, "--verify-min-heuristic", min=0.0, max=1.0),
    max_verify: int = typer.Option(25, "--max-verify", min=0, max=50),
    exemplar_dir: Path | None = typer.Option(None, "--exemplar-dir"),
) -> None:
    """Stateless single-cycle runner for Cloud Run Jobs (syncs state/catalog with GCS)."""
    from tesla_osint.verifier import load_exemplars

    settings = Settings()
    settings.ensure_dirs()
    cycle_ts = int(time.time())
    dt = datetime.fromtimestamp(cycle_ts, tz=UTC)

    # Pull prior state from GCS if configured
    download_file_if_configured(settings.gcs_bucket, "state/state.db", settings.db_path)
    download_file_if_configured(settings.gcs_bucket, "state/catalog.json", settings.catalog_path)

    resolved_exemplar_dir = exemplar_dir
    if resolved_exemplar_dir is None:
        default_ex = Path("assets/exemplars")
        if default_ex.exists() and load_exemplars(default_ex):
            resolved_exemplar_dir = default_ex
    exemplars_used = len(load_exemplars(resolved_exemplar_dir))

    cameras = _load_or_sync_catalog(settings)
    selected = filter_cameras(cameras, geofence=geofence, limit=max_cameras)
    if not selected:
        console.print("[yellow]No cameras matched the filter.[/yellow]")
        raise typer.Exit(code=1)

    verify_summary: dict[str, object] = {
        "attempted": 0,
        "exemplars_used": exemplars_used,
        "verdicts": {},
        "hits": 0,
        "errors": 0,
        "error_samples": [],
    }
    with StateStore(settings.db_path) as store:
        poll_stats = asyncio.run(poll_once(selected, settings, store))
        detect_summary: dict[str, int] = {}
        if detect and not poll_stats.circuit_breaker_tripped:
            detect_summary = process_unprocessed_frames(
                settings,
                store,
                max_frames=max(1, len(selected)),
                min_heuristic_to_save=min_heuristic,
                neg_sample_rate=neg_sample_rate,
            )

        if verify and max_verify > 0 and not poll_stats.circuit_breaker_tripped:
            v_results = run_verification_batch(
                settings,
                store,
                provider=verify_provider,
                limit=max_verify,
                min_heuristic=verify_min_heuristic,
                exemplar_dir=resolved_exemplar_dir,
            )
            verdict_counts: Counter[str] = Counter()
            err_samples: list[str] = []
            err_count = 0
            for item in v_results:
                if "error" in item:
                    err_count += 1
                    if len(err_samples) < 3:
                        err_samples.append(str(item["error"])[:240])
                elif "verdict" in item:
                    verdict_counts[str(item["verdict"])] += 1
            verify_summary = {
                "provider": verify_provider,
                "model": (
                    settings.gemini_screen_model
                    if verify_provider == "gemini"
                    else settings.anthropic_screen_model
                ),
                "attempted": len(v_results),
                "exemplars_used": exemplars_used,
                "verdicts": dict(verdict_counts),
                "hits": verdict_counts["confirmed_cybercab"]
                + verdict_counts["possible_needs_review"],
                "errors": err_count,
                "error_samples": err_samples,
            }

        top = store.get_top_candidates(limit=5, prioritize_hits=True)
        known_placeholders = store.count_placeholders()
        store.checkpoint()

    manifest = {
        "cycle_ts": cycle_ts,
        "timestamp_utc": dt.isoformat(),
        "geofence": geofence,
        "max_cameras": max_cameras,
        "poll": poll_stats.__dict__,
        "known_placeholders": known_placeholders,
        "detect": detect_summary,
        "verify": verify_summary,
        "top_candidates": [
            {
                "candidate_id": r["candidate_id"],
                "camera_id": r["camera_id"],
                "heuristic_score": r["heuristic_score"],
                "yolo_conf": r["yolo_conf"],
                "vlm_verdict": r.get("vlm_verdict"),
                "vlm_confidence": r.get("vlm_confidence"),
            }
            for r in top
        ],
    }
    manifests_dir = settings.data_dir / "manifests"
    manifests_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = manifests_dir / f"cycle_{cycle_ts}.json"
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    # Push updated state, catalog, and cycle manifest back to GCS
    manifest_obj = f"manifests/{dt.year:04d}/{dt.month:02d}/{dt.day:02d}/cycle_{cycle_ts}.json"
    upload_file_if_configured(
        settings.gcs_bucket, manifest_obj, manifest_path, content_type="application/json"
    )
    upload_file_if_configured(
        settings.gcs_bucket, "state/state.db", settings.db_path, content_type="application/x-sqlite3"
    )
    upload_file_if_configured(
        settings.gcs_bucket,
        "state/catalog.json",
        settings.catalog_path,
        content_type="application/json",
    )

    console.print_json(data=manifest)


@app.command("daemon")
def daemon_cmd(
    geofence: str | None = typer.Option("austin_metro", "--geofence"),
    max_cameras: int | None = typer.Option(None, "--max-cameras"),
    interval_sec: int = typer.Option(300, "--interval-sec", min=60),
    yolo_imgsz: int = typer.Option(960, "--yolo-imgsz", min=320, max=2560),
    min_heuristic: float = typer.Option(0.18, "--min-heuristic", min=0.0, max=1.0),
    neg_sample_rate: float = typer.Option(0.02, "--neg-sample-rate", min=0.0, max=1.0),
    upload_raw: bool = typer.Option(False, "--upload-raw/--no-upload-raw"),
    raw_retention_hours: float = typer.Option(24.0, "--raw-retention-hours", min=1.0),
    raw_downsample_rate: float = typer.Option(0.02, "--raw-downsample-rate", min=0.0, max=1.0),
    verify: bool = typer.Option(True, "--verify/--no-verify"),
    verify_provider: Literal["gemini", "anthropic", "dry-run"] = typer.Option(
        "gemini", "--verify-provider"
    ),
    verify_min_heuristic: float = typer.Option(0.32, "--verify-min-heuristic", min=0.0, max=1.0),
    verify_min_embedding: float | None = typer.Option(
        None, "--verify-min-embedding", min=0.0, max=1.0
    ),
    max_verify: int = typer.Option(20, "--max-verify", min=0, max=200),
    stage2_model: Path | None = typer.Option(None, "--stage2-model"),
    stage2_gcs_object: str | None = typer.Option(None, "--stage2-gcs-object"),
    stage2_limit_per_cycle: int = typer.Option(600, "--stage2-limit-per-cycle", min=0, max=5000),
    stage2_startup_backlog_limit: int = typer.Option(
        10000, "--stage2-startup-backlog-limit", min=0, max=50000
    ),
    startup_verify_burst: int = typer.Option(150, "--startup-verify-burst", min=0, max=300),
    review_every_cycles: int = typer.Option(6, "--review-every-cycles", min=0),
    review_limit: int = typer.Option(80, "--review-limit", min=10),
    retention_every_cycles: int = typer.Option(3, "--retention-every-cycles", min=1),
    pipelined: bool = typer.Option(True, "--pipelined/--no-pipelined"),
    exemplar_dir: Path | None = typer.Option(None, "--exemplar-dir"),
    data_floor_ts: float | None = typer.Option(None, "--data-floor-ts"),
    max_cycles: int = typer.Option(0, "--max-cycles", min=0),
) -> None:
    """Continuous worker loop for Spot GCE VMs with 24h local raw retention & graceful shutdown."""
    from tesla_osint.verifier import load_exemplars

    settings = Settings()
    settings.ensure_dirs()
    stop_requested = False

    def _handle_stop(_signum: int, _frame: object) -> None:
        nonlocal stop_requested
        stop_requested = True

    signal.signal(signal.SIGTERM, _handle_stop)
    signal.signal(signal.SIGINT, _handle_stop)

    # Seed persistent volume from GCS on first boot
    if not settings.db_path.exists():
        download_file_if_configured(settings.gcs_bucket, "state/state.db", settings.db_path)
    if not settings.catalog_path.exists():
        download_file_if_configured(settings.gcs_bucket, "state/catalog.json", settings.catalog_path)

    resolved_exemplar_dir = exemplar_dir
    if resolved_exemplar_dir is None:
        default_ex = Path("assets/exemplars")
        if default_ex.exists() and load_exemplars(default_ex):
            resolved_exemplar_dir = default_ex
    exemplars_used = len(load_exemplars(resolved_exemplar_dir))

    model_path = stage2_model or settings.stage2_model_path
    gcs_model_obj = stage2_gcs_object or settings.stage2_gcs_object
    if gcs_model_obj and settings.gcs_bucket:
        dl_dest = settings.data_dir / Path(gcs_model_obj).name
        if download_file_if_configured(settings.gcs_bucket, gcs_model_obj, dl_dest):
            model_path = dl_dest

    scorer = Stage2Scorer(model_path) if model_path and model_path.exists() else None
    active_min_embedding: float | None = None
    if scorer is not None:
        try:
            active_min_embedding = (
                verify_min_embedding
                if verify_min_embedding is not None
                else (scorer.recommended_threshold or settings.verify_min_embedding)
            )
        except Exception as exc:
            console.print(f"[yellow]Stage-2 model load failed: {exc}[/yellow]")
            scorer = None
            active_min_embedding = None

    detector = VehicleDetector(
        weights=settings.yolo_weights,
        imgsz=yolo_imgsz,
        conf=settings.yolo_conf,
    )
    limiter = SlidingWindowRateLimiter(
        max_requests_per_5min=settings.max_requests_per_5min,
        max_rps=settings.max_rps,
        jitter_ms_min=settings.jitter_ms_min,
        jitter_ms_max=settings.jitter_ms_max,
    )

    cycle_idx = 0
    with StateStore(settings.db_path) as store:
        # 0. Optionally enforce hard data floor (deletes pre-cutoff frames/candidates/local files)
        if data_floor_ts is not None:
            prune_summary = store.prune_before(
                data_floor_ts,
                delete_local_files=True,
                manifests_dir=settings.data_dir / "manifests",
            )
            console.print(
                json.dumps(
                    {"event": "startup_prune_before", "cutoff_ts": data_floor_ts, **prune_summary}
                ),
                soft_wrap=True,
            )
            if prune_summary["frames_deleted"] > 0 or prune_summary["candidates_deleted"] > 0:
                upload_file_if_configured(
                    settings.gcs_bucket,
                    "state/state.db",
                    settings.db_path,
                    content_type="application/x-sqlite3",
                )

        # 1. Pull latest human labels from GCS so state.db stays authoritative
        try:
            label_sync = sync_labels_from_gcs(settings.gcs_bucket, store)
            console.print(json.dumps({"event": "startup_label_sync", **label_sync}), soft_wrap=True)
        except Exception as exc:
            console.print(f"[yellow]Startup label sync skipped: {exc}[/yellow]")

        regate_summary = regate_unlabeled_hits(store, settings)
        console.print(json.dumps({"event": "startup_regate", **regate_summary}), soft_wrap=True)

        # 1b. Backfill tight license plate bounding boxes on existing confirmed Cybercabs
        if verify and verify_provider == "gemini" and not stop_requested:
            try:
                pb_summary = backfill_plate_boxes(store, settings, limit=500)
                if pb_summary.get("checked", 0) > 0:
                    store.checkpoint()
                    upload_file_if_configured(
                        settings.gcs_bucket,
                        "state/state.db",
                        settings.db_path,
                        content_type="application/x-sqlite3",
                    )
                console.print(
                    json.dumps({"event": "startup_plate_backfill", **pb_summary}),
                    soft_wrap=True,
                )
            except Exception as exc:
                console.print(f"[yellow]Startup plate backfill skipped: {exc}[/yellow]")

        # 1c. Mirror confirmed/review/human-labeled assets under permanent hits/ prefix in GCS
        if settings.gcs_bucket and not stop_requested:
            try:
                mirror_summary = mirror_protected_hits_in_gcs(
                    settings.gcs_bucket,
                    store,
                    max_workers=settings.gcs_upload_workers,
                )
                console.print(
                    json.dumps({"event": "startup_hit_mirror", **mirror_summary}),
                    soft_wrap=True,
                )
            except Exception as exc:
                console.print(f"[yellow]Startup hit mirror skipped: {exc}[/yellow]")

        # 2. One-time CPU backlog scoring pass with Stage-2 model before entering main loop
        if scorer is not None and stage2_startup_backlog_limit > 0 and not stop_requested:
            total_scored = 0
            while total_scored < stage2_startup_backlog_limit and not stop_requested:
                chunk_lim = min(500, stage2_startup_backlog_limit - total_scored)
                try:
                    n = score_unscored_candidates(
                        store,
                        scorer.model_path,
                        limit=chunk_lim,
                        min_heuristic=verify_min_heuristic,
                        unverified_only=True,
                        min_crop_dim=settings.confirm_min_crop_dim,
                        gcs_bucket=settings.gcs_bucket,
                        scorer=scorer,
                    )
                except Exception as exc:
                    console.print(f"[yellow]Startup Stage-2 backlog error: {exc}[/yellow]")
                    break
                total_scored += n
                if n == 0:
                    break
            store.checkpoint()
            upload_file_if_configured(
                settings.gcs_bucket,
                "state/state.db",
                settings.db_path,
                content_type="application/x-sqlite3",
            )
            console.print(
                json.dumps(
                    {
                        "event": "startup_stage2_backlog",
                        "scored": total_scored,
                        "min_embedding": active_min_embedding,
                    }
                ),
                soft_wrap=True,
            )

        # 3. One-time burst verification pass to drain top Stage-2-cleared queue items
        if verify and startup_verify_burst > 0 and not stop_requested:
            try:
                burst_res = run_verification_batch(
                    settings,
                    store,
                    provider=verify_provider,
                    limit=startup_verify_burst,
                    min_heuristic=verify_min_heuristic,
                    min_embedding=active_min_embedding,
                    exemplar_dir=resolved_exemplar_dir,
                )
                burst_counts: Counter[str] = Counter()
                burst_errors = 0
                for item in burst_res:
                    if "error" in item:
                        burst_errors += 1
                    elif "verdict" in item:
                        burst_counts[str(item["verdict"])] += 1
                store.checkpoint()
                upload_file_if_configured(
                    settings.gcs_bucket,
                    "state/state.db",
                    settings.db_path,
                    content_type="application/x-sqlite3",
                )
                console.print(
                    json.dumps(
                        {
                            "event": "startup_verify_burst",
                            "attempted": len(burst_res),
                            "verdicts": dict(burst_counts),
                            "errors": burst_errors,
                            "min_embedding": active_min_embedding,
                        }
                    ),
                    soft_wrap=True,
                )
            except Exception as exc:
                console.print(f"[yellow]Startup verify burst skipped: {exc}[/yellow]")

        resolved_exemplars = load_exemplars(resolved_exemplar_dir)

        def _run_poll_phase(selected_cams: list[CameraRecord]) -> tuple[PollStats, float]:
            t0 = time.monotonic()
            with StateStore(settings.db_path) as poll_store:
                p_stats = asyncio.run(
                    poll_once(
                        selected_cams,
                        settings,
                        poll_store,
                        limiter=limiter,
                        upload_raw=upload_raw,
                    )
                )
            return p_stats, round(time.monotonic() - t0, 2)

        def _run_process_phase(
            cycle_num: int,
            cams_all: list[CameraRecord],
            max_frames_limit: int,
        ) -> tuple[dict[str, int], int, dict[str, object], dict[str, int], bool, float]:
            t0 = time.monotonic()
            det_summary: dict[str, int] = {}
            if not stop_requested:
                det_summary = process_unprocessed_frames(
                    settings,
                    store,
                    detector=detector,
                    max_frames=max_frames_limit,
                    min_heuristic_to_save=min_heuristic,
                    neg_sample_rate=neg_sample_rate,
                )

            s2_scored = 0
            if scorer is not None and stage2_limit_per_cycle > 0 and not stop_requested:
                try:
                    s2_scored = score_unscored_candidates(
                        store,
                        scorer.model_path,
                        limit=stage2_limit_per_cycle,
                        min_heuristic=verify_min_heuristic,
                        unverified_only=True,
                        min_crop_dim=settings.confirm_min_crop_dim,
                        gcs_bucket=settings.gcs_bucket,
                        scorer=scorer,
                    )
                except Exception as exc:
                    console.print(f"[yellow]Stage-2 scoring skipped: {exc}[/yellow]")

            ver_summary: dict[str, object] = {
                "attempted": 0,
                "exemplars_used": exemplars_used,
                "verdicts": {},
                "hits": 0,
                "errors": 0,
                "error_samples": [],
            }
            if verify and max_verify > 0 and not stop_requested:
                v_results = run_verification_batch(
                    settings,
                    store,
                    provider=verify_provider,
                    limit=max_verify,
                    min_heuristic=verify_min_heuristic,
                    min_embedding=active_min_embedding,
                    exemplar_dir=resolved_exemplar_dir,
                )
                verdict_counts: Counter[str] = Counter()
                err_samples: list[str] = []
                err_count = 0
                for item in v_results:
                    if "error" in item:
                        err_count += 1
                        if len(err_samples) < 3:
                            err_samples.append(str(item["error"])[:240])
                    elif "verdict" in item:
                        verdict_counts[str(item["verdict"])] += 1
                ver_summary = {
                    "provider": verify_provider,
                    "model": (
                        settings.gemini_screen_model
                        if verify_provider == "gemini"
                        else settings.anthropic_screen_model
                    ),
                    "attempted": len(v_results),
                    "exemplars_used": exemplars_used,
                    "verdicts": dict(verdict_counts),
                    "hits": verdict_counts["confirmed_cybercab"]
                    + verdict_counts["possible_needs_review"],
                    "errors": err_count,
                    "error_samples": err_samples,
                }
            if verify and verify_provider == "gemini":
                ver_summary["context_cache"] = get_gemini_cache_status(
                    settings.gemini_screen_model,
                    SYSTEM_PROMPT,
                    resolved_exemplars,
                )

            ret_summary: dict[str, int] = {}
            if cycle_num == 1 or cycle_num % retention_every_cycles == 0:
                ret_summary = sweep_raw_retention(
                    settings,
                    store,
                    retention_hours=raw_retention_hours,
                    downsample_rate=raw_downsample_rate,
                    batch_limit=1200,
                )
                cand_retention = sweep_candidate_assets(
                    settings,
                    store,
                    min_heuristic=verify_min_heuristic,
                    min_embedding=active_min_embedding,
                    min_crop_dim=settings.confirm_min_crop_dim,
                    batch_limit=1200,
                )
                ret_summary.update(cand_retention)

            rev_uploaded = False
            if review_every_cycles > 0 and (cycle_num == 1 or cycle_num % review_every_cycles == 0):
                try:
                    generate_review_html(
                        store,
                        settings.review_path,
                        cameras=cams_all,
                        limit=review_limit,
                        gcs_bucket=settings.gcs_bucket,
                    )
                    upload_file_if_configured(
                        settings.gcs_bucket,
                        "reports/review.html",
                        settings.review_path,
                        content_type="text/html",
                    )
                    rev_uploaded = bool(settings.gcs_bucket)
                except Exception as exc:
                    console.print(f"[yellow]Review refresh skipped: {exc}[/yellow]")

            return det_summary, s2_scored, ver_summary, ret_summary, rev_uploaded, round(time.monotonic() - t0, 2)

        while not stop_requested:
            cycle_start = time.monotonic()
            cycle_ts = int(time.time())
            dt = datetime.fromtimestamp(cycle_ts, tz=UTC)
            cycle_idx += 1

            cameras = _load_or_sync_catalog(settings)
            selected = filter_cameras(cameras, geofence=geofence, limit=max_cameras)
            if not selected:
                console.print("[yellow]No cameras matched the filter; stopping daemon.[/yellow]")
                break

            if pipelined:
                with ThreadPoolExecutor(max_workers=1) as poll_exec:
                    poll_future = poll_exec.submit(_run_poll_phase, selected)
                    (
                        detect_summary,
                        stage2_scored,
                        verify_summary,
                        retention_summary,
                        review_uploaded,
                        proc_elapsed,
                    ) = _run_process_phase(cycle_idx, cameras, max(1, len(selected) * 2))
                    poll_stats, poll_elapsed = poll_future.result()
            else:
                poll_stats, poll_elapsed = _run_poll_phase(selected)
                if not poll_stats.circuit_breaker_tripped and not stop_requested:
                    (
                        detect_summary,
                        stage2_scored,
                        verify_summary,
                        retention_summary,
                        review_uploaded,
                        proc_elapsed,
                    ) = _run_process_phase(cycle_idx, cameras, max(1, len(selected)))
                else:
                    detect_summary = {}
                    stage2_scored = 0
                    verify_summary = {
                        "attempted": 0,
                        "exemplars_used": exemplars_used,
                        "verdicts": {},
                        "hits": 0,
                        "errors": 0,
                        "error_samples": [],
                    }
                    retention_summary = {}
                    review_uploaded = False
                    proc_elapsed = 0.0

            elapsed_sec = round(time.monotonic() - cycle_start, 2)
            manifest = {
                "mode": "daemon",
                "pipelined": pipelined,
                "cycle": cycle_idx,
                "cycle_ts": cycle_ts,
                "timestamp_utc": dt.isoformat(),
                "elapsed_sec": elapsed_sec,
                "poll_elapsed_sec": poll_elapsed,
                "process_elapsed_sec": proc_elapsed,
                "geofence": geofence,
                "selected_cameras": len(selected),
                "yolo_imgsz": yolo_imgsz,
                "upload_raw": upload_raw,
                "poll": poll_stats.__dict__,
                "detect": detect_summary,
                "stage2_scored": stage2_scored,
                "stage2_min_score": active_min_embedding,
                "verify": verify_summary,
                "retention": retention_summary,
                "review_uploaded": review_uploaded,
            }
            manifests_dir = settings.data_dir / "manifests"
            manifests_dir.mkdir(parents=True, exist_ok=True)
            manifest_path = manifests_dir / f"cycle_{cycle_ts}.json"
            manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

            store.checkpoint()
            manifest_obj = (
                f"manifests/{dt.year:04d}/{dt.month:02d}/{dt.day:02d}/cycle_{cycle_ts}.json"
            )
            upload_file_if_configured(
                settings.gcs_bucket, manifest_obj, manifest_path, content_type="application/json"
            )
            upload_file_if_configured(
                settings.gcs_bucket,
                "state/state.db",
                settings.db_path,
                content_type="application/x-sqlite3",
            )
            upload_file_if_configured(
                settings.gcs_bucket,
                "state/catalog.json",
                settings.catalog_path,
                content_type="application/json",
            )
            console.print(json.dumps(manifest), soft_wrap=True)

            if max_cycles > 0 and cycle_idx >= max_cycles:
                break

            pause_sec = (
                settings.circuit_breaker_429_pause_sec
                if poll_stats.circuit_breaker_tripped
                else max(0.0, interval_sec - (time.monotonic() - cycle_start))
            )
            deadline = time.monotonic() + pause_sec
            while not stop_requested and time.monotonic() < deadline:
                time.sleep(min(1.0, max(0.0, deadline - time.monotonic())))

        # Graceful shutdown flush on SIGTERM/SIGINT preemption
        if stop_requested:
            store.checkpoint()
            upload_file_if_configured(
                settings.gcs_bucket,
                "state/state.db",
                settings.db_path,
                content_type="application/x-sqlite3",
            )
            console.print(json.dumps({"event": "daemon_shutdown_flushed", "cycle": cycle_idx}))


@app.command("prune-before")
def prune_before_cmd(
    cutoff_ts: float = typer.Option(..., "--cutoff-ts", min=0.0),
    delete_local_files: bool = typer.Option(True, "--delete-local-files/--no-delete-local-files"),
) -> None:
    """Delete frames and candidates captured before cutoff_ts and reclaim SQLite disk space."""
    settings = Settings()
    settings.ensure_dirs()
    with StateStore(settings.db_path) as store:
        summary = store.prune_before(
            cutoff_ts,
            delete_local_files=delete_local_files,
            manifests_dir=settings.data_dir / "manifests",
        )
        if summary["frames_deleted"] > 0 or summary["candidates_deleted"] > 0:
            upload_file_if_configured(
                settings.gcs_bucket,
                "state/state.db",
                settings.db_path,
                content_type="application/x-sqlite3",
            )
    console.print_json(data={"cutoff_ts": cutoff_ts, **summary})


if __name__ == "__main__":
    app()
