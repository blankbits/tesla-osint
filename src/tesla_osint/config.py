"""Configuration and hard rate-limit safety bounds for tesla-osint."""

from __future__ import annotations

from pathlib import Path

from pydantic import Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

# Bounding boxes as (min_lat, min_lon, max_lat, max_lon)
GEOFENCES: dict[str, tuple[float, float, float, float]] = {
    "downtown_core": (30.245, -97.775, 30.295, -97.715),
    "central_austin": (30.210, -97.810, 30.360, -97.680),
    "austin_metro": (30.120, -97.920, 30.520, -97.580),
}

# Approximate downtown Austin reference (Congress Ave & 6th St) for priority sorting
DOWNTOWN_CENTER: tuple[float, float] = (30.2672, -97.7431)


class Settings(BaseSettings):
    """Runtime settings with hard safety limits protecting upstream public endpoints."""

    model_config = SettingsConfigDict(
        env_prefix="TESLA_OSINT_",
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    catalog_url: str = "https://data.austintexas.gov/resource/b4k4-adkb.json"
    image_url_template: str = "https://cctv.austinmobility.io/image/{camera_id}.jpg"
    user_agent: str = (
        "tesla-osint/0.1 (+https://github.com/blankbits/tesla-osint; "
        "City of Austin Open Data research)"
    )

    # Hard safety bounds strictly below City of Austin's 1,000 req / 5 min cap
    max_requests_per_5min: int = Field(default=750, ge=1, le=900)
    max_rps: float = Field(default=2.0, gt=0.0, le=3.0)
    jitter_ms_min: int = Field(default=50, ge=0, le=2000)
    jitter_ms_max: int = Field(default=150, ge=0, le=5000)
    max_concurrency: int = Field(default=4, ge=1, le=8)
    request_timeout_sec: float = Field(default=15.0, gt=0.0, le=60.0)
    respect_expires_header: bool = True
    circuit_breaker_429_pause_sec: int = Field(default=300, ge=30, le=3600)
    circuit_breaker_5xx_threshold: int = Field(default=5, ge=2, le=50)
    catalog_max_age_hours: float = Field(default=24.0, gt=0.0)
    placeholder_backoff_threshold: int = Field(default=3, ge=1, le=20)
    placeholder_backoff_sec: int = Field(default=3600, ge=300, le=86400)
    stale_backoff_threshold: int = Field(default=6, ge=2, le=100)
    stale_backoff_sec: int = Field(default=3600, ge=300, le=86400)
    stale_backoff_jitter_sec: int = Field(default=600, ge=0, le=3600)
    min_poll_interval_sec: int = Field(default=240, ge=0, le=3600)
    poll_ready_wait_sec: float = Field(default=20.0, ge=0.0, le=120.0)
    pipelined_daemon: bool = True

    # Storage, retention & GCP
    data_dir: Path = Path("data")
    gcs_bucket: str | None = None
    gcs_upload_workers: int = Field(default=12, ge=1, le=32)
    upload_raw_frames: bool = True
    upload_stage1_crops: bool = False
    raw_retention_hours: float = Field(default=24.0, ge=1.0, le=720.0)
    candidate_asset_retention_hours: float = Field(default=48.0, ge=1.0, le=720.0)
    raw_downsample_rate: float = Field(default=0.02, ge=0.0, le=1.0)
    disk_high_water_pct: float = Field(default=85.0, ge=50.0, le=98.0)
    gcp_project: str = "tesla-osint"
    gcp_region: str = "us-east1"
    vertex_location: str = "global"

    # Detection & heuristic defaults
    yolo_weights: str = "yolo11n.pt"
    yolo_imgsz: int = Field(default=960, ge=320, le=2560)
    yolo_conf: float = Field(default=0.25, gt=0.0, le=1.0)
    crop_pad_ratio: float = Field(default=0.25, ge=0.0, le=1.0)
    min_crop_dim: int = Field(default=32, ge=8, le=512)
    daytime_luma_threshold: float = Field(default=65.0, ge=0.0, le=255.0)
    min_heuristic_upload: float = Field(default=0.18, ge=0.0, le=1.0)
    neg_sample_rate: float = Field(default=0.02, ge=0.0, le=1.0)
    stage2_model_path: Path | None = None
    stage2_gcs_object: str | None = None

    # VLM defaults (gemini-2.5-flash-lite retired Oct 2026)
    gemini_screen_model: str = "gemini-3.5-flash-lite"
    gemini_escalate_model: str = "gemini-3.8-flash"
    anthropic_screen_model: str = "claude-haiku-4-5"
    anthropic_escalate_model: str = "claude-sonnet-4-5"
    verify_min_heuristic: float = Field(default=0.32, ge=0.0, le=1.0)
    verify_min_embedding: float = Field(default=0.35, ge=0.0, le=1.0)
    verify_max_per_cycle: int = Field(default=20, ge=0, le=200)
    confirm_min_vlm_conf_day: float = Field(default=0.95, ge=0.5, le=1.0)
    confirm_min_vlm_conf_night: float = Field(default=0.98, ge=0.5, le=1.0)
    confirm_min_crop_dim: int = Field(default=56, ge=16, le=512)
    confirm_escalate_gemini: bool = True
    use_context_cache: bool = True
    context_cache_ttl_sec: int = Field(default=3600, ge=300, le=86400)

    @model_validator(mode="after")
    def _validate_jitter(self) -> Settings:
        if self.jitter_ms_max < self.jitter_ms_min:
            raise ValueError("jitter_ms_max must be >= jitter_ms_min")
        return self

    @property
    def catalog_path(self) -> Path:
        return self.data_dir / "catalog.json"

    @property
    def db_path(self) -> Path:
        return self.data_dir / "state.db"

    @property
    def raw_dir(self) -> Path:
        return self.data_dir / "raw"

    @property
    def crops_dir(self) -> Path:
        return self.data_dir / "crops"

    @property
    def context_dir(self) -> Path:
        return self.data_dir / "context"

    @property
    def review_path(self) -> Path:
        return self.data_dir / "review.html"

    def ensure_dirs(self) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.raw_dir.mkdir(parents=True, exist_ok=True)
        self.crops_dir.mkdir(parents=True, exist_ok=True)
        self.context_dir.mkdir(parents=True, exist_ok=True)
