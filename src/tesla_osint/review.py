"""Self-contained static HTML review gallery for rapid candidate triage."""

from __future__ import annotations

import base64
import html
import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from tesla_osint.catalog import CameraRecord
from tesla_osint.storage import StateStore


def _img_data_uri(path_str: str | None) -> str:
    if not path_str:
        return ""
    p = Path(path_str)
    if not p.exists():
        return ""
    b64 = base64.b64encode(p.read_bytes()).decode("ascii")
    return f"data:image/jpeg;base64,{b64}"


def generate_review_html(
    store: StateStore,
    output_path: Path,
    *,
    cameras: list[CameraRecord] | None = None,
    limit: int = 50,
    min_heuristic: float = 0.0,
) -> int:
    """Build a self-contained HTML triage gallery embedding candidate crops & context images."""
    cam_map = {c.camera_id: c.location_name for c in (cameras or [])}
    candidates = store.get_top_candidates(limit=limit, min_heuristic=min_heuristic)

    cards_html: list[str] = []
    for cand in candidates:
        cid = html.escape(str(cand["candidate_id"]))
        cam_id = str(cand["camera_id"])
        loc_name = html.escape(cam_map.get(cam_id, f"Camera {cam_id}"))
        ts = datetime.fromtimestamp(float(cand["captured_at"]), tz=UTC).strftime(
            "%Y-%m-%d %H:%M:%S UTC"
        )
        h_score = float(cand["heuristic_score"])
        y_conf = float(cand["yolo_conf"])
        emb_score = cand.get("embedding_score")
        emb_str = f"{float(emb_score):.3f}" if emb_score is not None else "—"
        verdict = html.escape(str(cand.get("vlm_verdict") or "unverified"))
        v_conf = cand.get("vlm_confidence")
        v_conf_str = f"{float(v_conf):.2f}" if v_conf is not None else "—"
        day_label = "DAY" if cand.get("is_daytime") else "NIGHT"
        crop_uri = _img_data_uri(cand.get("crop_path"))
        ctx_uri = _img_data_uri(cand.get("context_path"))

        details: dict[str, Any] = {}
        if cand.get("heuristic_json"):
            try:
                details = json.loads(cand["heuristic_json"])
            except ValueError:
                details = {}

        gold_frac = details.get("gold_frac", "—")
        oversat = details.get("oversat_frac", "—")
        badge_cls = "badge-pos" if verdict == "confirmed_cybercab" else (
            "badge-warn" if verdict == "possible_needs_review" else "badge-muted"
        )

        ctx_block = (
            f'<img class="ctx" src="{ctx_uri}" alt="context {cid}" />'
            if ctx_uri
            else '<div class="missing">No context</div>'
        )
        cards_html.append(
            f"""
            <article class="card">
              <div class="media">
                <img class="crop" src="{crop_uri}" alt="crop {cid}" />
                {ctx_block}
              </div>
              <div class="meta">
                <div class="title">
                  <strong>Cam {html.escape(cam_id)}</strong> — {loc_name}
                  <span class="badge {badge_cls}">{verdict} ({v_conf_str})</span>
                </div>
                <div class="sub">{ts} · {day_label} · {cand['crop_width']}×{cand['crop_height']}px</div>
                <div class="scores">
                  <span>Heuristic: <b>{h_score:.3f}</b></span>
                  <span>Gold%: <b>{gold_frac}</b></span>
                  <span>Oversat%: <b>{oversat}</b></span>
                  <span>YOLO: <b>{y_conf:.2f}</b></span>
                  <span>Emb: <b>{emb_str}</b></span>
                </div>
                <div class="id">{cid}</div>
              </div>
            </article>
            """
        )

    body = "\n".join(cards_html) if cards_html else "<p>No candidates found.</p>"
    page = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>tesla-osint Review Gallery ({len(candidates)} candidates)</title>
  <style>
    body {{ font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 24px; background: #0f172a; color: #e2e8f0; }}
    header {{ margin-bottom: 20px; border-bottom: 1px solid #334155; padding-bottom: 12px; }}
    header h1 {{ margin: 0 0 6px 0; font-size: 20px; }}
    header p {{ margin: 0; color: #94a3b8; font-size: 13px; }}
    .grid {{ display: grid; grid-template-columns: repeat(auto-fill, minmax(520px, 1fr)); gap: 16px; }}
    .card {{ background: #1e293b; border: 1px solid #334155; border-radius: 10px; overflow: hidden; }}
    .media {{ display: grid; grid-template-columns: 180px 1fr; gap: 8px; padding: 10px; background: #0b1220; align-items: center; }}
    .crop {{ width: 100%; height: 150px; object-fit: contain; background: #020617; border-radius: 6px; }}
    .ctx {{ width: 100%; height: 150px; object-fit: cover; border-radius: 6px; }}
    .meta {{ padding: 10px 14px 12px; font-size: 13px; }}
    .title {{ display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 4px; flex-wrap: wrap; }}
    .sub {{ color: #94a3b8; font-size: 12px; margin-bottom: 8px; }}
    .scores {{ display: flex; gap: 12px; flex-wrap: wrap; font-size: 12px; color: #cbd5e1; }}
    .id {{ margin-top: 8px; font-family: ui-monospace, monospace; font-size: 11px; color: #64748b; }}
    .badge {{ padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }}
    .badge-pos {{ background: #166534; color: #dcfce7; }}
    .badge-warn {{ background: #92400e; color: #fef3c7; }}
    .badge-muted {{ background: #334155; color: #cbd5e1; }}
  </style>
</head>
<body>
  <header>
    <h1>tesla-osint — Candidate Review Gallery</h1>
    <p>Showing top {len(candidates)} candidates (min heuristic {min_heuristic:.2f}). Source: City of Austin Open Data (Austin Transportation &amp; Public Works Department).</p>
  </header>
  <main class="grid">
    {body}
  </main>
</body>
</html>
"""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(page, encoding="utf-8")
    return len(candidates)
