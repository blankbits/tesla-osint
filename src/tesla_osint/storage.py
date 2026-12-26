"""SQLite state store and optional GCS mirroring."""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from pathlib import Path
from typing import Any

LEGACY_LABEL_REMAP: dict[str, str] = {
    "tesla_other": "hard_negative",
    "waymo": "hard_negative",
}


def normalize_human_label(label: str) -> str:
    """Collapse removed legacy label classes into hard_negative."""
    cleaned = str(label).strip()
    return LEGACY_LABEL_REMAP.get(cleaned, cleaned)


@dataclass(slots=True)
class CameraState:
    camera_id: str
    etag: str | None = None
    last_modified: str | None = None
    expires_at: float | None = None
    last_sha256: str | None = None
    last_poll_at: float | None = None
    consecutive_errors: int = 0
    consecutive_placeholders: int = 0
    consecutive_unchanged: int = 0
    backoff_until: float | None = None


class StateStore:
    """SQLite-backed state, placeholder hash registry, frame metadata, and candidates."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(str(self.db_path), timeout=30.0)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode=WAL;")
        self._conn.execute("PRAGMA busy_timeout=30000;")
        self._conn.execute("PRAGMA foreign_keys=ON;")
        self._init_schema()
        self._migrate_schema()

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
                consecutive_errors INTEGER NOT NULL DEFAULT 0,
                consecutive_placeholders INTEGER NOT NULL DEFAULT 0,
                consecutive_unchanged INTEGER NOT NULL DEFAULT 0,
                backoff_until REAL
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
                vehicle_count INTEGER,
                retention_state TEXT NOT NULL DEFAULT 'local'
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
            CREATE INDEX IF NOT EXISTS idx_candidates_frame ON candidates(frame_id);
            CREATE INDEX IF NOT EXISTS idx_frames_captured ON frames(captured_at);
            """
        )
        self._conn.commit()

    def _migrate_schema(self) -> None:
        """Idempotently add newer columns to legacy SQLite state databases."""
        cam_cols = {
            str(r["name"])
            for r in self._conn.execute("PRAGMA table_info(camera_state)").fetchall()
        }
        if "consecutive_placeholders" not in cam_cols:
            self._conn.execute(
                "ALTER TABLE camera_state "
                "ADD COLUMN consecutive_placeholders INTEGER NOT NULL DEFAULT 0"
            )
        if "consecutive_unchanged" not in cam_cols:
            self._conn.execute(
                "ALTER TABLE camera_state "
                "ADD COLUMN consecutive_unchanged INTEGER NOT NULL DEFAULT 0"
            )
        if "backoff_until" not in cam_cols:
            self._conn.execute("ALTER TABLE camera_state ADD COLUMN backoff_until REAL")

        frame_cols = {
            str(r["name"]) for r in self._conn.execute("PRAGMA table_info(frames)").fetchall()
        }
        if "retention_state" not in frame_cols:
            self._conn.execute(
                "ALTER TABLE frames ADD COLUMN retention_state TEXT NOT NULL DEFAULT 'local'"
            )
        self._conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_frames_retention_captured "
            "ON frames(retention_state, captured_at)"
        )
        self._conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_frames_captured ON frames(captured_at)"
        )
        self._conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_candidates_frame ON candidates(frame_id)"
        )
        self._conn.execute(
            "UPDATE candidates SET human_label = 'hard_negative' "
            "WHERE human_label IN ('tesla_other', 'waymo')"
        )
        self._conn.commit()

    def checkpoint(self) -> None:
        """Flush WAL contents into the main SQLite file before GCS snapshot uploads."""
        self._conn.commit()
        self._conn.execute("PRAGMA wal_checkpoint(TRUNCATE);")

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
            consecutive_placeholders=int(row["consecutive_placeholders"] or 0),
            consecutive_unchanged=int(row["consecutive_unchanged"] or 0),
            backoff_until=row["backoff_until"],
        )

    def get_camera_last_poll_map(self) -> dict[str, float | None]:
        """Return mapping of camera_id -> last_poll_at for oldest-first polling."""
        rows = self._conn.execute("SELECT camera_id, last_poll_at FROM camera_state").fetchall()
        return {str(r["camera_id"]): r["last_poll_at"] for r in rows}

    def get_camera_schedule_map(
        self,
    ) -> dict[str, tuple[float | None, float | None, float | None]]:
        """Return camera_id -> (last_poll_at, expires_at, backoff_until) for phase-locked polling."""
        rows = self._conn.execute(
            "SELECT camera_id, last_poll_at, expires_at, backoff_until FROM camera_state"
        ).fetchall()
        return {
            str(r["camera_id"]): (r["last_poll_at"], r["expires_at"], r["backoff_until"])
            for r in rows
        }

    def upsert_camera_state(self, state: CameraState) -> None:
        self._conn.execute(
            """
            INSERT INTO camera_state (
                camera_id, etag, last_modified, expires_at,
                last_sha256, last_poll_at, consecutive_errors,
                consecutive_placeholders, consecutive_unchanged, backoff_until
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(camera_id) DO UPDATE SET
                etag = excluded.etag,
                last_modified = excluded.last_modified,
                expires_at = excluded.expires_at,
                last_sha256 = excluded.last_sha256,
                last_poll_at = excluded.last_poll_at,
                consecutive_errors = excluded.consecutive_errors,
                consecutive_placeholders = excluded.consecutive_placeholders,
                consecutive_unchanged = excluded.consecutive_unchanged,
                backoff_until = excluded.backoff_until
            """,
            (
                state.camera_id,
                state.etag,
                state.last_modified,
                state.expires_at,
                state.last_sha256,
                state.last_poll_at,
                state.consecutive_errors,
                state.consecutive_placeholders,
                state.consecutive_unchanged,
                state.backoff_until,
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

    def get_frames_older_than(
        self, cutoff_ts: float, limit: int = 5000
    ) -> list[dict[str, Any]]:
        rows = self._conn.execute(
            """
            SELECT f.*,
                   EXISTS (
                       SELECT 1 FROM candidates c
                       WHERE c.frame_id = f.frame_id
                         AND (
                             c.vlm_verdict IN ('confirmed_cybercab', 'possible_needs_review')
                             OR c.human_label IS NOT NULL
                         )
                   ) AS has_protected_candidate
            FROM frames f
            WHERE f.captured_at < ? AND f.retention_state = 'local'
            ORDER BY f.captured_at ASC
            LIMIT ?
            """,
            (cutoff_ts, limit),
        ).fetchall()
        return [dict(r) for r in rows]

    def get_oldest_unprotected_local_frames(self, limit: int = 1000) -> list[dict[str, Any]]:
        rows = self._conn.execute(
            """
            SELECT f.*
            FROM frames f
            WHERE f.retention_state = 'local'
              AND NOT EXISTS (
                  SELECT 1 FROM candidates c
                  WHERE c.frame_id = f.frame_id
                    AND (
                        c.vlm_verdict IN ('confirmed_cybercab', 'possible_needs_review')
                        OR c.human_label IS NOT NULL
                    )
              )
            ORDER BY f.captured_at ASC
            LIMIT ?
            """,
            (limit,),
        ).fetchall()
        return [dict(r) for r in rows]

    def mark_frame_retention(
        self, frame_id: str, retention_state: str, gcs_uri: str | None = None
    ) -> None:
        self._conn.execute(
            """
            UPDATE frames
            SET retention_state = ?, gcs_uri = COALESCE(?, gcs_uri)
            WHERE frame_id = ?
            """,
            (retention_state, gcs_uri, frame_id),
        )
        self._conn.commit()

    def get_unscored_candidates(
        self,
        limit: int = 200,
        *,
        min_heuristic: float = 0.0,
        unverified_only: bool = False,
        min_crop_dim: int | None = None,
    ) -> list[dict[str, Any]]:
        query = "SELECT * FROM candidates WHERE embedding_score IS NULL AND heuristic_score >= ?"
        params: list[Any] = [min_heuristic]
        if unverified_only:
            query += " AND vlm_verdict IS NULL"
        if min_crop_dim is not None and min_crop_dim > 0:
            query += " AND MIN(crop_width, crop_height) >= ?"
            params.append(min_crop_dim)
        query += " ORDER BY heuristic_score DESC, created_at DESC LIMIT ?"
        params.append(limit)
        rows = self._conn.execute(query, params).fetchall()
        return [dict(r) for r in rows]

    def get_prunable_candidate_assets(
        self,
        cutoff_ts: float,
        *,
        min_heuristic: float,
        min_embedding: float,
        min_crop_dim: int,
        limit: int = 5000,
    ) -> list[dict[str, Any]]:
        """Return non-protected candidates whose local crop/context files can be pruned."""
        rows = self._conn.execute(
            """
            SELECT candidate_id, crop_path, context_path
            FROM candidates
            WHERE created_at < ?
              AND human_label IS NULL
              AND (
                  vlm_verdict IS NULL
                  OR vlm_verdict NOT IN ('confirmed_cybercab', 'possible_needs_review')
              )
              AND (
                  vlm_verdict IS NOT NULL
                  OR heuristic_score < ?
                  OR (embedding_score IS NOT NULL AND embedding_score < ?)
                  OR MIN(crop_width, crop_height) < ?
              )
            ORDER BY created_at ASC
            LIMIT ?
            """,
            (cutoff_ts, min_heuristic, min_embedding, min_crop_dim, limit),
        ).fetchall()
        return [dict(r) for r in rows]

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
        prioritize_hits: bool = False,
        min_embedding: float | None = None,
        min_crop_dim: int | None = None,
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
        if min_embedding is not None and min_embedding > 0.0:
            query += " AND (c.embedding_score IS NULL OR c.embedding_score >= ?)"
            params.append(min_embedding)
        if min_crop_dim is not None and min_crop_dim > 0:
            query += " AND MIN(c.crop_width, c.crop_height) >= ?"
            params.append(min_crop_dim)
        if prioritize_hits:
            query += (
                " ORDER BY CASE c.vlm_verdict"
                " WHEN 'confirmed_cybercab' THEN 0"
                " WHEN 'possible_needs_review' THEN 1"
                " ELSE 2 END ASC,"
                " COALESCE(c.embedding_score, c.heuristic_score) DESC,"
                " c.heuristic_score DESC LIMIT ?"
            )
        else:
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

    def update_candidate_human_labels(self, labels: dict[str, str]) -> int:
        """Bulk update human_label by candidate_id; returns number of rows updated."""
        if not labels:
            return 0
        updated = 0
        for cand_id, label in labels.items():
            cur = self._conn.execute(
                "UPDATE candidates SET human_label = ? WHERE candidate_id = ?",
                (normalize_human_label(label), str(cand_id).strip()),
            )
            updated += cur.rowcount
        self._conn.commit()
        return updated

    def get_labeled_candidates(self) -> list[dict[str, Any]]:
        rows = self._conn.execute(
            """
            SELECT * FROM candidates
            WHERE human_label IS NOT NULL
            ORDER BY created_at ASC
            """
        ).fetchall()
        return [dict(r) for r in rows]

    def get_stats_summary(self, recent_hit_limit: int = 10) -> dict[str, Any]:
        """Return aggregate dataset, VLM verdict, human label, and hit statistics."""
        frame_row = self._conn.execute(
            """
            SELECT
                COUNT(*) AS total,
                SUM(CASE WHEN is_daytime = 1 THEN 1 ELSE 0 END) AS daytime,
                SUM(CASE WHEN is_daytime = 0 THEN 1 ELSE 0 END) AS night,
                COUNT(DISTINCT camera_id) AS distinct_cameras
            FROM frames
            """
        ).fetchone()
        cand_total_row = self._conn.execute("SELECT COUNT(*) FROM candidates").fetchone()
        vlm_rows = self._conn.execute(
            "SELECT COALESCE(vlm_verdict, 'unverified') AS k, COUNT(*) AS n "
            "FROM candidates GROUP BY k"
        ).fetchall()
        human_rows = self._conn.execute(
            "SELECT COALESCE(human_label, 'unlabeled') AS k, COUNT(*) AS n "
            "FROM candidates GROUP BY k"
        ).fetchall()
        hit_rows = self._conn.execute(
            """
            SELECT c.candidate_id, c.camera_id, c.heuristic_score, c.yolo_conf,
                   c.vlm_verdict, c.vlm_confidence, c.human_label, f.captured_at
            FROM candidates c
            JOIN frames f ON f.frame_id = c.frame_id
            WHERE c.vlm_verdict IN ('confirmed_cybercab', 'possible_needs_review')
            ORDER BY
                CASE c.vlm_verdict WHEN 'confirmed_cybercab' THEN 0 ELSE 1 END ASC,
                c.vlm_confidence DESC,
                f.captured_at DESC
            LIMIT ?
            """,
            (recent_hit_limit,),
        ).fetchall()
        return {
            "frames": {
                "total": int(frame_row["total"] or 0),
                "daytime": int(frame_row["daytime"] or 0),
                "night": int(frame_row["night"] or 0),
                "distinct_cameras": int(frame_row["distinct_cameras"] or 0),
            },
            "known_placeholders": self.count_placeholders(),
            "candidates_total": int(cand_total_row[0] if cand_total_row else 0),
            "vlm_verdicts": {str(r["k"]): int(r["n"]) for r in vlm_rows},
            "human_labels": {str(r["k"]): int(r["n"]) for r in human_rows},
            "recent_hits": [dict(r) for r in hit_rows],
        }

    def prune_before(
        self,
        cutoff_ts: float,
        *,
        delete_local_files: bool = True,
        manifests_dir: Path | None = None,
    ) -> dict[str, int]:
        """Delete frames/candidates captured before cutoff_ts and reclaim disk space.

        Preserves camera_state and known_placeholders so polling cadences and offline
        backoffs continue undisturbed. Safe and fast to call idempotently on restart.
        """
        old_frames = self._conn.execute(
            "SELECT frame_id, local_path FROM frames WHERE captured_at < ?",
            (cutoff_ts,),
        ).fetchall()
        old_cands = self._conn.execute(
            """
            SELECT c.candidate_id, c.crop_path, c.context_path
            FROM candidates c
            JOIN frames f ON f.frame_id = c.frame_id
            WHERE f.captured_at < ?
            """,
            (cutoff_ts,),
        ).fetchall()

        manifests_deleted = 0
        if manifests_dir is not None and manifests_dir.exists():
            for mf in manifests_dir.glob("cycle_*.json"):
                stem_ts = mf.stem.removeprefix("cycle_")
                try:
                    if float(stem_ts) < cutoff_ts:
                        mf.unlink(missing_ok=True)
                        manifests_deleted += 1
                except ValueError:
                    continue

        if not old_frames and not old_cands:
            return {
                "frames_deleted": 0,
                "candidates_deleted": 0,
                "files_deleted": 0,
                "manifests_deleted": manifests_deleted,
                "vacuumed": 0,
            }

        paths_to_unlink: list[Path] = []
        if delete_local_files:
            for r in old_frames:
                lp = r["local_path"]
                if lp:
                    paths_to_unlink.append(Path(str(lp)))
            for r in old_cands:
                for col in ("crop_path", "context_path"):
                    val = r[col]
                    if val:
                        paths_to_unlink.append(Path(str(val)))

        cur_cands = self._conn.execute(
            "DELETE FROM candidates WHERE frame_id IN (SELECT frame_id FROM frames WHERE captured_at < ?)",
            (cutoff_ts,),
        )
        cur_frames = self._conn.execute(
            "DELETE FROM frames WHERE captured_at < ?",
            (cutoff_ts,),
        )
        self._conn.commit()

        files_deleted = 0
        for p in paths_to_unlink:
            try:
                if p.exists():
                    p.unlink(missing_ok=True)
                    files_deleted += 1
            except OSError:
                continue

        self._conn.execute("PRAGMA wal_checkpoint(TRUNCATE);")
        self._conn.execute("VACUUM;")
        return {
            "frames_deleted": int(cur_frames.rowcount),
            "candidates_deleted": int(cur_cands.rowcount),
            "files_deleted": files_deleted,
            "manifests_deleted": manifests_deleted,
            "vacuumed": 1,
        }



_GCS_CLIENT_LOCK = threading.Lock()
_GCS_CLIENT: Any = None


def _get_gcs_client() -> Any:
    """Return a thread-safe singleton google.cloud.storage.Client."""
    global _GCS_CLIENT
    if _GCS_CLIENT is None:
        with _GCS_CLIENT_LOCK:
            if _GCS_CLIENT is None:
                from google.cloud import storage  # Lazy optional import

                _GCS_CLIENT = storage.Client()
    return _GCS_CLIENT


def upload_bytes_if_configured(
    data: bytes,
    object_path: str,
    bucket_name: str | None,
    content_type: str = "image/jpeg",
) -> str | None:
    """Upload bytes to GCS if a bucket is configured; otherwise return None."""
    if not bucket_name:
        return None
    bucket = _get_gcs_client().bucket(bucket_name)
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

    bucket = _get_gcs_client().bucket(bucket_name)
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
    bucket = _get_gcs_client().bucket(bucket_name)
    blob = bucket.blob(object_path)
    blob.upload_from_filename(str(src_path), content_type=content_type)
    return f"gs://{bucket_name}/{object_path}"


def upload_batch_if_configured(
    bucket_name: str | None,
    items: Sequence[tuple[str, bytes | Path, str]],
    *,
    max_workers: int = 12,
) -> dict[str, str]:
    """Upload multiple (object_path, bytes_or_path, content_type) entries in parallel.

    Returns a mapping of {object_path: gs_uri} for all successfully uploaded entries.
    """
    if not bucket_name or not items:
        return {}

    bucket = _get_gcs_client().bucket(bucket_name)

    def _upload_one(entry: tuple[str, bytes | Path, str]) -> tuple[str, str] | None:
        obj_path, payload, content_type = entry
        blob = bucket.blob(obj_path)
        if isinstance(payload, Path):
            if not payload.exists():
                return None
            blob.upload_from_filename(str(payload), content_type=content_type)
        else:
            blob.upload_from_string(payload, content_type=content_type)
        return obj_path, f"gs://{bucket_name}/{obj_path}"

    uploaded: dict[str, str] = {}
    workers = max(1, min(max_workers, len(items)))
    with ThreadPoolExecutor(max_workers=workers) as executor:
        futures = [executor.submit(_upload_one, entry) for entry in items]
        for fut in as_completed(futures):
            result = fut.result()
            if result is not None:
                obj_path, gs_uri = result
                uploaded[obj_path] = gs_uri
    return uploaded


def download_batch_if_configured(
    bucket_name: str | None,
    items: Sequence[tuple[str, Path]],
    *,
    max_workers: int = 12,
) -> dict[str, bool]:
    """Download multiple (object_path, dest_path) entries in parallel.

    Returns a mapping of {object_path: True|False} indicating download success.
    """
    if not bucket_name or not items:
        return {}
    from google.api_core.exceptions import NotFound

    bucket = _get_gcs_client().bucket(bucket_name)

    def _download_one(entry: tuple[str, Path]) -> tuple[str, bool]:
        obj_path, dest_path = entry
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        blob = bucket.blob(obj_path)
        try:
            blob.download_to_filename(str(dest_path))
            return obj_path, True
        except NotFound:
            return obj_path, False

    results: dict[str, bool] = {}
    workers = max(1, min(max_workers, len(items)))
    with ThreadPoolExecutor(max_workers=workers) as executor:
        futures = [executor.submit(_download_one, entry) for entry in items]
        for fut in as_completed(futures):
            obj_path, ok = fut.result()
            results[obj_path] = ok
    return results


def sync_labels_from_gcs(
    bucket_name: str | None,
    store: StateStore,
    *,
    prefix: str = "labels/",
) -> dict[str, int]:
    """Download and merge all JSON label files under prefix from GCS into store."""
    if not bucket_name:
        return {"files": 0, "labels_loaded": 0, "rows_updated": 0}

    bucket = _get_gcs_client().bucket(bucket_name)
    blobs = sorted(
        (b for b in bucket.list_blobs(prefix=prefix) if b.name.endswith(".json")),
        key=lambda b: b.name,
    )
    merged: dict[str, str] = {}
    files = 0
    for blob in blobs:
        try:
            raw = json.loads(blob.download_as_text(encoding="utf-8"))
        except Exception:
            continue
        if isinstance(raw, dict):
            files += 1
            for k, v in raw.items():
                if isinstance(v, str) and v.strip():
                    merged[str(k).strip()] = normalize_human_label(v)

    updated = store.update_candidate_human_labels(merged) if merged else 0
    return {"files": files, "labels_loaded": len(merged), "rows_updated": updated}


def mirror_protected_hits_in_gcs(
    bucket_name: str | None,
    store: StateStore,
    *,
    max_workers: int = 12,
) -> dict[str, int]:
    """Ensure confirmed, review, and human-labeled candidates have permanent copies under hits/."""
    if not bucket_name:
        return {"checked": 0, "copied": 0, "already_present": 0, "missing": 0}

    rows = store._conn.execute(
        """
        SELECT candidate_id, crop_path, context_path
        FROM candidates
        WHERE vlm_verdict IN ('confirmed_cybercab', 'possible_needs_review')
           OR human_label IS NOT NULL
        """
    ).fetchall()
    if not rows:
        return {"checked": 0, "copied": 0, "already_present": 0, "missing": 0}

    bucket = _get_gcs_client().bucket(bucket_name)

    def _ensure_one(row: Any) -> str:
        cid = str(row["candidate_id"])
        specs = [
            (f"hits/crops/{cid}.jpg", f"crops/{cid}.jpg", row["crop_path"]),
            (f"hits/context/{cid}.jpg", f"context/{cid}.jpg", row["context_path"]),
        ]
        saw_copy = False
        saw_missing = False
        for dst_name, src_name, local_str in specs:
            if not src_name.startswith("crops/") and not local_str:
                continue
            dst_blob = bucket.blob(dst_name)
            if dst_blob.exists():
                continue
            local_p = Path(str(local_str)) if local_str else None
            src_blob = bucket.blob(src_name)
            if src_blob.exists():
                bucket.copy_blob(src_blob, bucket, dst_name)
                saw_copy = True
            elif local_p is not None and local_p.exists():
                dst_blob.upload_from_filename(str(local_p), content_type="image/jpeg")
                saw_copy = True
            else:
                saw_missing = True
        if saw_copy:
            return "copied"
        if saw_missing:
            return "missing"
        return "already_present"

    copied = 0
    already_present = 0
    missing = 0
    workers = max(1, min(max_workers, len(rows)))
    with ThreadPoolExecutor(max_workers=workers) as executor:
        futures = [executor.submit(_ensure_one, r) for r in rows]
        for fut in as_completed(futures):
            status = fut.result()
            if status == "copied":
                copied += 1
            elif status == "missing":
                missing += 1
            else:
                already_present += 1

    return {
        "checked": len(rows),
        "copied": copied,
        "already_present": already_present,
        "missing": missing,
    }

