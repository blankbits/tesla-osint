"""City of Austin Socrata traffic camera catalog sync and spatial filtering."""

from __future__ import annotations

import json
import math
import time
from collections.abc import Iterable
from pathlib import Path
from typing import Any

import httpx
from pydantic import BaseModel

from tesla_osint.config import DOWNTOWN_CENTER, GEOFENCES, Settings


class CameraRecord(BaseModel):
    """Normalized camera metadata from data.austintexas.gov (b4k4-adkb)."""

    camera_id: str
    location_name: str = ""
    camera_status: str = ""
    camera_mfg: str = ""
    signal_eng_area: str = ""
    council_district: str = ""
    screenshot_address: str = ""
    lat: float | None = None
    lon: float | None = None
    modified_date: str | None = None

    @classmethod
    def from_socrata(cls, row: dict[str, Any], image_url_template: str) -> CameraRecord:
        cam_id = str(row.get("camera_id", "")).strip()
        lat: float | None = None
        lon: float | None = None
        loc = row.get("location")
        if isinstance(loc, dict):
            coords = loc.get("coordinates")
            if isinstance(coords, (list, tuple)) and len(coords) >= 2:
                try:
                    lon = float(coords[0])
                    lat = float(coords[1])
                except (TypeError, ValueError):
                    lat, lon = None, None

        screenshot = str(row.get("screenshot_address") or "").strip()
        if not screenshot and cam_id:
            screenshot = image_url_template.format(camera_id=cam_id)

        return cls(
            camera_id=cam_id,
            location_name=" ".join(str(row.get("location_name") or "").split()),
            camera_status=str(row.get("camera_status") or "").strip(),
            camera_mfg=str(row.get("camera_mfg") or "").strip(),
            signal_eng_area=str(row.get("signal_eng_area") or "").strip(),
            council_district=str(row.get("council_district") or "").strip(),
            screenshot_address=screenshot,
            lat=lat,
            lon=lon,
            modified_date=str(row.get("modified_date") or "").strip() or None,
        )


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance between two WGS-84 coordinates in kilometers."""
    r = 6371.0088
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    d_phi = math.radians(lat2 - lat1)
    d_lambda = math.radians(lon2 - lon1)
    a = (
        math.sin(d_phi / 2.0) ** 2
        + math.cos(phi1) * math.cos(phi2) * math.sin(d_lambda / 2.0) ** 2
    )
    return 2.0 * r * math.asin(min(1.0, math.sqrt(a)))


async def fetch_catalog(
    settings: Settings,
    status: str | None = "TURNED_ON",
    client: httpx.AsyncClient | None = None,
    page_size: int = 1000,
) -> list[CameraRecord]:
    """Fetch paginated camera metadata from the City of Austin Socrata JSON API."""
    owns_client = client is None
    if owns_client:
        client = httpx.AsyncClient(
            timeout=settings.request_timeout_sec,
            headers={"User-Agent": settings.user_agent},
        )

    assert client is not None
    records: list[CameraRecord] = []
    offset = 0

    try:
        while True:
            params: dict[str, str | int] = {
                "$limit": page_size,
                "$offset": offset,
                "$order": "camera_id ASC",
            }
            if status:
                params["$where"] = f"camera_status='{status}'"

            resp = await client.get(settings.catalog_url, params=params)
            resp.raise_for_status()
            rows = resp.json()
            if not rows:
                break

            for row in rows:
                rec = CameraRecord.from_socrata(row, settings.image_url_template)
                if rec.camera_id:
                    records.append(rec)

            if len(rows) < page_size:
                break
            offset += page_size
    finally:
        if owns_client:
            await client.aclose()

    return records


def save_catalog(cameras: Iterable[CameraRecord], path: Path) -> None:
    """Persist camera catalog JSON with metadata envelope."""
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "fetched_at_epoch": time.time(),
        "source": "City of Austin Open Data Portal (b4k4-adkb)",
        "count": 0,
        "cameras": [],
    }
    cam_list = [cam.model_dump() for cam in cameras]
    payload["count"] = len(cam_list)
    payload["cameras"] = cam_list
    path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def load_catalog(path: Path) -> tuple[list[CameraRecord], float]:
    """Load cached catalog JSON and return (cameras, age_hours)."""
    raw = json.loads(path.read_text(encoding="utf-8"))
    fetched_at = float(raw.get("fetched_at_epoch", 0.0))
    age_hours = max(0.0, (time.time() - fetched_at) / 3600.0) if fetched_at > 0 else float("inf")
    cameras = [CameraRecord.model_validate(item) for item in raw.get("cameras", [])]
    return cameras, age_hours


def filter_cameras(
    cameras: Iterable[CameraRecord],
    geofence: str | None = None,
    center: tuple[float, float] | None = None,
    radius_km: float | None = None,
    areas: Iterable[str] | None = None,
    status: str | None = "TURNED_ON",
    limit: int | None = None,
) -> list[CameraRecord]:
    """Filter and priority-sort cameras closest to downtown (or custom center)."""
    bbox: tuple[float, float, float, float] | None = None
    if geofence:
        if geofence not in GEOFENCES:
            valid = ", ".join(sorted(GEOFENCES))
            raise ValueError(f"Unknown geofence '{geofence}'. Valid options: {valid}")
        bbox = GEOFENCES[geofence]

    area_set = {a.strip().upper() for a in areas if a.strip()} if areas else None
    sort_center = center if center is not None else DOWNTOWN_CENTER

    filtered: list[CameraRecord] = []
    for cam in cameras:
        if status and cam.camera_status.upper() != status.upper():
            continue
        if area_set and cam.signal_eng_area.upper() not in area_set:
            continue

        if bbox is not None:
            if cam.lat is None or cam.lon is None:
                continue
            min_lat, min_lon, max_lat, max_lon = bbox
            if not (min_lat <= cam.lat <= max_lat and min_lon <= cam.lon <= max_lon):
                continue

        if center is not None and radius_km is not None:
            if cam.lat is None or cam.lon is None:
                continue
            if haversine_km(center[0], center[1], cam.lat, cam.lon) > radius_km:
                continue

        filtered.append(cam)

    def _dist_key(cam: CameraRecord) -> tuple[float, str]:
        if cam.lat is None or cam.lon is None:
            return (float("inf"), cam.camera_id)
        return (haversine_km(sort_center[0], sort_center[1], cam.lat, cam.lon), cam.camera_id)

    filtered.sort(key=_dist_key)
    if limit is not None:
        return filtered[:limit]
    return filtered
