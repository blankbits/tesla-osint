"""SQLite state store and optional GCS mirroring."""

from __future__ import annotations

import json
import sqlite3
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any


@dataclass(slots=True)
class CameraState:
    camera_id: str
    etag: str | None = None
    last_modified: str | None = None
    expires_at: float | None = None
    last_sha256: str | None = None
    last_poll_at: float | None = None
    consecutive_errors: int = 0


class StateStore:
    """SQLite-backed state, placeholder hash registry, frame metadata, and candidates."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(str(self.db_path))
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode=WAL;")
        self._conn.execute("PRAGMA foreign_keys=ON;")
        self._init_schema()

    def _init_schema(self) -> None:
        self._conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS camera_state (
                camera_id TEXT PRIMARY KEY,
                etag TEXT,
                last_modified TEXT,
                expires_at REAL,
                last_sha256 TEXT,
                last_poll_at REAL,
                consecutive_errors INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS known_placeholders (
                sha256 TEXT PRIMARY KEY,
                first_seen_at REAL NOT NULL,
                hit_count INTEGER NOT NULL DEFAULT 1,
                note TEXT
            );

            CREATE TABLE IF NOT EXISTS frames (
                frame_id TEXT PRIMARY KEY,
                camera_id TEXT NOT NULL,
                captured_at REAL NOT NULL,
                last_modified TEXT,
                sha256 TEXT NOT NULL,
                width INTEGER NOT NULL,
                height INTEGER NOT NULL,
                mean_luma REAL NOT NULL,
                is_daytime INTEGER NOT NULL,
                local_path TEXT NOT NULL,
                gcs_uri TEXT,
                vehicle_count INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_frames_camera ON frames(camera_id);
            CREATE INDEX IF NOT EXISTS idx_frames_sha ON frames(sha256);

            CREATE TABLE IF NOT EXISTS candidates (
                candidate_id TEXT PRIMARY KEY,
                frame_id TEXT NOT NULL,
                camera_id TEXT NOT NULL,
                bbox_json TEXT NOT NULL,
                crop_width INTEGER NOT NULL,
                crop_height INTEGER NOT NULL,
                yolo_conf REAL NOT NULL,
                heuristic_score REAL NOT NULL,
                heuristic_json TEXT,
                embedding_score REAL,
                crop_path TEXT NOT NULL,
                context_path TEXT,
                vlm_verdict TEXT,
                vlm_confidence REAL,
                vlm_json TEXT,
                human_label TEXT,
                created_at REAL NOT NULL,
                FOREIGN KEY (frame_id) REFERENCES frames(frame_id)
            );
            CREATE INDEX IF NOT EXISTS idx_candidates_score ON candidates(heuristic_score DESC);
            CREATE INDEX IF NOT EXISTS idx_candidates_camera ON candidates(camera_id);
            """
        )
        self._conn.commit()

    def close(self) -> None:
        self._conn.close()

    def __enter__(self) -> StateStore:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    # --- Camera state ---
    def get_camera_state(self, camera_id: str) -> CameraState:
        row = self._conn.execute(
            "SELECT * FROM camera_state WHERE camera_id = ?", (camera_id,)
        ).fetchone()
        if row is None:
            return CameraState(camera_id=camera_id)
        return CameraState(
            camera_id=row["camera_id"],
            etag=row["etag"],
            last_modified=row["last_modified"],
            expires_at=row["expires_at"],
            last_sha256=row["last_sha256"],
            last_poll_at=row["last_poll_at"],
            consecutive_errors=int(row["consecutive_errors"]),
        )

    def upsert_camera_state(self, state: CameraState) -> None:
        self._conn.execute(
            """
            INSERT INTO camera_state (
                camera_id, etag, last_modified, expires_at,
                last_sha256, last_poll_at, consecutive_errors
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(camera_id) DO UPDATE SET
                etag = excluded.etag,
                last_modified = excluded.last_modified,
                expires_at = excluded.expires_at,
                last_sha256 = excluded.last_sha256,
                last_poll_at = excluded.last_poll_at,
                consecutive_errors = excluded.consecutive_errors
            """,
            (
                state.camera_id,
                state.etag,
                state.last_modified,
                state.expires_at,
                state.last_sha256,
                state.last_poll_at,
                state.consecutive_errors,
            ),
        )
        self._conn.commit()

    # --- Placeholders ---
    def is_known_placeholder(self, sha256: str) -> bool:
        row = self._conn.execute(
            "SELECT 1 FROM known_placeholders WHERE sha256 = ?", (sha256,)
        ).fetchone()
        return row is not None

    def register_placeholder(
        self, sha256: str, note: str = "auto_cross_camera_duplicate", increment: int = 1
    ) -> None:
        self._conn.execute(
            """
            INSERT INTO known_placeholders (sha256, first_seen_at, hit_count, note)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(sha256) DO UPDATE SET
                hit_count = hit_count + excluded.hit_count
            """,
            (sha256, time.time(), increment, note),
        )
        self._conn.commit()

    def count_placeholders(self) -> int:
        row = self._conn.execute("SELECT COUNT(*) FROM known_placeholders").fetchone()
        return int(row[0]) if row else 0

    # --- Frames ---
    def insert_frame(
        self,
        *,
        frame_id: str,
        camera_id: str,
        captured_at: float,
        last_modified: str | None,
        sha256: str,
        width: int,
        height: int,
        mean_luma: float,
        is_daytime: bool,
        local_path: str,
        gcs_uri: str | None = None,
        vehicle_count: int | None = None,
    ) -> None:
        self._conn.execute(
            """
            INSERT OR IGNORE INTO frames (
                frame_id, camera_id, captured_at, last_modified, sha256,
                width, height, mean_luma, is_daytime, local_path, gcs_uri, vehicle_count
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                frame_id,
                camera_id,
                captured_at,
                last_modified,
                sha256,
                width,
                height,
                mean_luma,
                int(is_daytime),
                local_path,
                gcs_uri,
                vehicle_count,
            ),
        )
        self._conn.commit()

    def get_unprocessed_frames(self, limit: int = 100) -> list[dict[str, Any]]:
        rows = self._conn.execute(
            """
            SELECT * FROM frames
            WHERE vehicle_count IS NULL
            ORDER BY captured_at DESC
            LIMIT ?
            """,
            (limit,),
        ).fetchall()
        return [dict(r) for r in rows]

    def get_frames(self, limit: int = 100, daytime_only: bool = False) -> list[dict[str, Any]]:
        if daytime_only:
            rows = self._conn.execute(
                "SELECT * FROM frames WHERE is_daytime = 1 ORDER BY captured_at DESC LIMIT ?",
                (limit,),
            ).fetchall()
        else:
            rows = self._conn.execute(
                "SELECT * FROM frames ORDER BY captured_at DESC LIMIT ?",
                (limit,),
            ).fetchall()
        return [dict(r) for r in rows]

    def set_frame_vehicle_count(self, frame_id: str, vehicle_count: int) -> None:
        self._conn.execute(
            "UPDATE frames SET vehicle_count = ? WHERE frame_id = ?",
            (vehicle_count, frame_id),
        )
        self._conn.commit()

    # --- Candidates ---
    def insert_candidate(
        self,
        *,
        candidate_id: str,
        frame_id: str,
        camera_id: str,
        bbox: list[float],
        crop_width: int,
        crop_height: int,
        yolo_conf: float,
        heuristic_score: float,
        heuristic_details: dict[str, Any] | None,
        crop_path: str,
        context_path: str | None = None,
        embedding_score: float | None = None,
    ) -> None:
        self._conn.execute(
            """
            INSERT OR REPLACE INTO candidates (
                candidate_id, frame_id, camera_id, bbox_json,
                crop_width, crop_height, yolo_conf, heuristic_score,
                heuristic_json, embedding_score, crop_path, context_path, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                candidate_id,
                frame_id,
                camera_id,
                json.dumps(bbox),
                crop_width,
                crop_height,
                yolo_conf,
                heuristic_score,
                json.dumps(heuristic_details) if heuristic_details is not None else None,
                embedding_score,
                crop_path,
                context_path,
                time.time(),
            ),
        )
        self._conn.commit()

    def get_top_candidates(
        self,
        limit: int = 50,
        min_heuristic: float = 0.0,
        unverified_only: bool = False,
    ) -> list[dict[str, Any]]:
        query = """
            SELECT c.*, f.captured_at, f.width AS frame_width, f.height AS frame_height,
                   f.mean_luma, f.is_daytime, f.local_path AS frame_path
            FROM candidates c
            JOIN frames f ON f.frame_id = c.frame_id
            WHERE c.heuristic_score >= ?
        """
        params: list[Any] = [min_heuristic]
        if unverified_only:
            query += " AND c.vlm_verdict IS NULL"
        query += (
            " ORDER BY COALESCE(c.embedding_score, c.heuristic_score) DESC,"
            " c.heuristic_score DESC LIMIT ?"
        )
        params.append(limit)
        rows = self._conn.execute(query, params).fetchall()
        return [dict(r) for r in rows]

    def update_candidate_vlm(
        self,
        *,
        candidate_id: str,
        verdict: str,
        confidence: float,
        payload: dict[str, Any],
    ) -> None:
        self._conn.execute(
            """
            UPDATE candidates
            SET vlm_verdict = ?, vlm_confidence = ?, vlm_json = ?
            WHERE candidate_id = ?
            """,
            (verdict, confidence, json.dumps(payload), candidate_id),
        )
        self._conn.commit()

    def update_candidate_embedding_score(self, candidate_id: str, score: float) -> None:
        self._conn.execute(
            "UPDATE candidates SET embedding_score = ? WHERE candidate_id = ?",
            (score, candidate_id),
        )
        self._conn.commit()

    def get_labeled_candidates(self) -> list[dict[str, Any]]:
        rows = self._conn.execute(
            """
            SELECT * FROM candidates
            WHERE human_label IS NOT NULL
            ORDER BY created_at ASC
            """
        ).fetchall()
        return [dict(r) for r in rows]


def upload_bytes_if_configured(
    data: bytes,
    object_path: str,
    bucket_name: str | None,
    content_type: str = "image/jpeg",
) -> str | None:
    """Upload bytes to GCS if a bucket is configured; otherwise return None."""
    if not bucket_name:
        return None
    from google.cloud import storage  # Lazy optional import

    client = storage.Client()
    bucket = client.bucket(bucket_name)
    blob = bucket.blob(object_path)
    blob.upload_from_string(data, content_type=content_type)
    return f"gs://{bucket_name}/{object_path}"


def download_file_if_configured(
    bucket_name: str | None,
    object_path: str,
    dest_path: Path,
) -> bool:
    """Download an object from GCS to dest_path if bucket_name is set and object exists."""
    if not bucket_name:
        return False
    from google.api_core.exceptions import NotFound
    from google.cloud import storage  # Lazy optional import

    client = storage.Client()
    bucket = client.bucket(bucket_name)
    blob = bucket.blob(object_path)
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        blob.download_to_filename(str(dest_path))
    except NotFound:
        return False
    return True


def upload_file_if_configured(
    bucket_name: str | None,
    object_path: str,
    src_path: Path,
    content_type: str = "application/octet-stream",
) -> str | None:
    """Upload a local file to GCS if bucket_name is set; otherwise return None."""
    if not bucket_name or not src_path.exists():
        return None
    from google.cloud import storage  # Lazy optional import

    client = storage.Client()
    bucket = client.bucket(bucket_name)
    blob = bucket.blob(object_path)
    blob.upload_from_filename(str(src_path), content_type=content_type)
    return f"gs://{bucket_name}/{object_path}"
