"""Typer CLI for tesla-osint ingestion, detection, verification, training, and review."""

from __future__ import annotations

import asyncio
import json
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal

import typer
from rich.console import Console
from rich.table import Table

from tesla_osint.catalog import fetch_catalog, filter_cameras, load_catalog, save_catalog
from tesla_osint.config import GEOFENCES, Settings
from tesla_osint.detector import process_unprocessed_frames
from tesla_osint.embeddings import train_embedding_classifier
from tesla_osint.poller import poll_once
from tesla_osint.review import generate_review_html
from tesla_osint.storage import (
    StateStore,
    download_file_if_configured,
    upload_file_if_configured,
)
from tesla_osint.synthetic import generate_synthetic_dataset
from tesla_osint.verifier import run_verification_batch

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
) -> None:
    """Generate a self-contained HTML review gallery of top-ranked candidates."""
    settings = Settings()
    cameras = []
    if settings.catalog_path.exists():
        cameras, _ = load_catalog(settings.catalog_path)
    out_path = output or settings.review_path
    with StateStore(settings.db_path) as store:
        count = generate_review_html(
            store, out_path, cameras=cameras, limit=limit, min_heuristic=min_heuristic
        )
    console.print(f"[green]Wrote {count} candidates to {out_path}[/green]")


@app.command("run-cycle")
def run_cycle_cmd(
    geofence: str | None = typer.Option(
        "downtown_core",
        "--geofence",
        help=f"Geofence preset ({', '.join(sorted(GEOFENCES))}).",
    ),
    max_cameras: int | None = typer.Option(
        100, "--max-cameras", help="Limit to N cameras closest to downtown."
    ),
    detect: bool = typer.Option(
        True, "--detect/--no-detect", help="Run Stage-1 YOLO cropper after polling."
    ),
    min_heuristic: float = typer.Option(0.0, "--min-heuristic", min=0.0, max=1.0),
) -> None:
    """Stateless single-cycle runner for Cloud Run Jobs (syncs state/catalog with GCS)."""
    settings = Settings()
    settings.ensure_dirs()
    cycle_ts = int(time.time())
    dt = datetime.fromtimestamp(cycle_ts, tz=UTC)

    # Pull prior state from GCS if configured
    download_file_if_configured(settings.gcs_bucket, "state/state.db", settings.db_path)
    download_file_if_configured(settings.gcs_bucket, "state/catalog.json", settings.catalog_path)

    cameras = _load_or_sync_catalog(settings)
    selected = filter_cameras(cameras, geofence=geofence, limit=max_cameras)
    if not selected:
        console.print("[yellow]No cameras matched the filter.[/yellow]")
        raise typer.Exit(code=1)

    with StateStore(settings.db_path) as store:
        poll_stats = asyncio.run(poll_once(selected, settings, store))
        detect_summary: dict[str, int] = {}
        if detect and not poll_stats.circuit_breaker_tripped:
            detect_summary = process_unprocessed_frames(
                settings,
                store,
                max_frames=max(1, len(selected)),
                min_heuristic_to_save=min_heuristic,
            )
        top = store.get_top_candidates(limit=5)
        known_placeholders = store.count_placeholders()

    manifest = {
        "cycle_ts": cycle_ts,
        "timestamp_utc": dt.isoformat(),
        "geofence": geofence,
        "max_cameras": max_cameras,
        "poll": poll_stats.__dict__,
        "known_placeholders": known_placeholders,
        "detect": detect_summary,
        "top_candidates": [
            {
                "candidate_id": r["candidate_id"],
                "camera_id": r["camera_id"],
                "heuristic_score": r["heuristic_score"],
                "yolo_conf": r["yolo_conf"],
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
        settings.gcs_bucket, "state/catalog.json", settings.catalog_path, content_type="application/json"
    )

    console.print_json(data=manifest)


if __name__ == "__main__":
    app()
