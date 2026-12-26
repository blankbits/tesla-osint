# tesla-osint

Rate-limit-compliant City of Austin public traffic camera ingestion and tiered **Tesla Cybercab** detection pipeline.

## Attribution & Fair Use

Traffic camera metadata and snapshots are sourced from the **City of Austin — Austin Transportation and Public Works Department** Open Data Portal:

- Camera Catalog: [`data.austintexas.gov/resource/b4k4-adkb.json`](https://data.austintexas.gov/Transportation-and-Mobility/Traffic-Cameras/b4k4-adkb)
- Image Endpoint: `https://cctv.austinmobility.io/image/{camera_id}.jpg`
- Terms of Use: [City of Austin Open Data Terms of Use (`ranj-cccq`)](https://data.austintexas.gov/stories/s/ranj-cccq)
- Upstream Publisher Code: [`cityofaustin/atd-cctv-images`](https://github.com/cityofaustin/atd-cctv-images)

### Compliance Guardrails Built Into This Pipeline
- **Rate-limit ceiling:** Hard-capped in Pydantic config (`max_requests_per_5min <= 900`, default `750`), maintaining ≥10% safety margin below the City of Austin's **1,000 requests / 5 minutes per client** limit.
- **Polite pacing:** Sliding 300-second window + max RPS limiter (default `2.0 req/s`, hard cap `3.0 req/s`) + random jitter (50–150 ms) + descriptive `User-Agent`.
- **Conditional HTTP & caching:** Respects `Expires` headers and sends `If-None-Match` (`ETag`) / `If-Modified-Since` to avoid redundant downloads.
- **429 / 5xx circuit breaker:** Immediately pauses all concurrent workers on HTTP `429` (honoring `Retry-After`) or repeated `5xx` responses.
- **Placeholder & duplicate filtering:** Auto-detects static `unavailable.jpg` fallback images across cameras via SHA-256 and drops frozen/unchanged frames before inference.
- **No third-party scraping:** Does **not** scrape `robotaxitracker.com` or any service whose Terms of Service prohibit automated scraping.
- **No PII extraction:** Vehicle-level detection only; does not perform license plate reading (ALPR) or facial recognition.

## Architecture (3-Stage Cascade)

```text
City of Austin Open Data (b4k4-adkb.json + cctv.austinmobility.io)
        │
        ▼
[Polite Poller]  ── Sliding window ≤750/5min, ETag/Expires, SHA-256 & unavailable.jpg dedup
        │
        ▼
[Stage 1: Detector]  ── YOLO11 (or VisDrone/MIO-TCD weights) vehicle cropper + SoM context frame
        │               + Day-1 metallic gold/champagne HSV/Lab heuristic scorer
        ▼
[Stage 2: Classifier] ── Optional SigLIP2 / DINOv2 + calibrated LogisticRegression
        │                (strict camera_id-grouped train/val/test splits)
        ▼
[Stage 3: Verifier]   ── Dual-image (crop + SoM context) VLM verification via
        │                Google Gemini (google-genai) or Anthropic Claude (with prompt caching)
        ▼
[Review Gallery]      ── Self-contained HTML triage report (data/review.html)
```

### Synthetic-to-Real Bootstrap
Use [`scripts/blender_render_cybercab.py`](scripts/blender_render_cybercab.py) to render a 3D Cybercab mesh (and hard-negative sedan/SUV meshes) from elevated CCTV pitch angles (15°–55°), then composite onto real Austin CCTV frames with `tesla-osint synth-generate` to bootstrap Stage 2 before collecting real verified sightings. Keep **100% of validation/test data** real Austin CCTV frames split by `camera_id`.

## Quickstart

```bash
uv venv .venv
uv pip install --python .venv/bin/python torch torchvision --index-url https://download.pytorch.org/whl/cpu
uv pip install --python .venv/bin/python -e ".[detect,gcp,vlm,dev]"

# 1. Sync active Austin cameras (1 Socrata request)
.venv/bin/tesla-osint sync-catalog

# 2. Poll 20 downtown cameras once (2% of 5-minute budget)
.venv/bin/tesla-osint poll --geofence downtown_core --max-cameras 20 --cycles 1

# 3. Run Stage-1 YOLO cropper + Day-1 gold heuristic scorer
.venv/bin/tesla-osint detect --max-frames 20

# 4. Dry-run Stage-3 VLM prompt generation on top candidates
.venv/bin/tesla-osint verify --provider dry-run --limit 5

# 5. Build visual review gallery
.venv/bin/tesla-osint review --limit 20
```

## Development

```bash
.venv/bin/ruff check src tests
.venv/bin/pytest -v
```

## GCP Cloud Run Job Deployment (Project: `tesla-osint`, Region: `us-east1`)

The container image defaults to `tesla-osint run-cycle --geofence downtown_core --max-cameras 100`, pulling/pushing `state/state.db` and `state/catalog.json` to GCS (`gs://tesla-osint-cctv-us-east1`) so each scheduled 5-minute Cloud Run Job execution is stateless and retains `crops/`, `context/`, and `manifests/` while expiring `raw/` frames after 30 days.

```bash
gcloud config set project tesla-osint
gcloud builds submit \
  --region=us-east1 \
  --default-buckets-behavior=regional-user-owned-bucket \
  --tag=us-east1-docker.pkg.dev/tesla-osint/tesla-osint/pipeline:latest \
  --project=tesla-osint --billing-project=tesla-osint --quiet .
```

Configure via environment variables with the `TESLA_OSINT_` prefix (e.g., `TESLA_OSINT_GCS_BUCKET=tesla-osint-cctv-us-east1`, `TESLA_OSINT_GCP_REGION=us-east1`, `TESLA_OSINT_MAX_REQUESTS_PER_5MIN=750`, `TESLA_OSINT_MAX_RPS=2.0`).

## License & Third-Party Notices

- **Original code:** Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE) for full attributions and notices.
- **City of Austin camera data & exemplars (`assets/exemplars/`):** Public Domain under the [City of Austin Open Data Terms of Use (`ranj-cccq`)](https://data.austintexas.gov/stories/s/ranj-cccq), not copyrighted by this repository, provided AS-IS, and not endorsed by the City of Austin or Tesla, Inc.
- **Stage-1 detector (`ultralytics`, YOLO11n):** Optional `[detect]` dependency and default container image bundle **Ultralytics** under **GNU AGPL-3.0** (unless commercially licensed). Combined distributions and network services bundling `ultralytics` must satisfy AGPL-3.0 source-availability obligations.
- **Stage-2 embeddings & CPU runtime:** `facebook/dinov2-small` and Intel OpenVINO are Apache-2.0.

