"""Self-contained interactive HTML review and labeling gallery."""

from __future__ import annotations

import base64
import html
import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from tesla_osint.catalog import CameraRecord
from tesla_osint.storage import StateStore, download_batch_if_configured

LABEL_CLASSES: list[tuple[str, str]] = [
    ("tesla_cybercab", "Cybercab"),
    ("hard_negative", "Hard Neg"),
    ("unidentifiable", "Unidentifiable"),
]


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
    gcs_bucket: str | None = None,
) -> int:
    """Build a self-contained HTML labeling gallery with localStorage & JSON export."""
    cam_map = {c.camera_id: c.location_name for c in (cameras or [])}
    candidates = store.get_top_candidates(
        limit=limit,
        min_heuristic=min_heuristic,
        prioritize_hits=True,
    )

    if gcs_bucket and candidates:
        missing_items: list[tuple[str, Path]] = []
        for cand in candidates:
            cid_raw = str(cand["candidate_id"])
            crop_p = Path(str(cand["crop_path"]))
            if not crop_p.exists():
                missing_items.append((f"crops/{cid_raw}.jpg", crop_p))
            ctx_str = cand.get("context_path")
            if ctx_str and not Path(str(ctx_str)).exists():
                missing_items.append((f"context/{cid_raw}.jpg", Path(str(ctx_str))))
        if missing_items:
            download_batch_if_configured(gcs_bucket, missing_items)

    initial_labels: dict[str, str] = {}
    cards_html: list[str] = []
    for cand in candidates:
        cid_raw = str(cand["candidate_id"])
        cid = html.escape(cid_raw)
        if cand.get("human_label"):
            initial_labels[cid_raw] = str(cand["human_label"])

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

        vlm_note = ""
        if cand.get("vlm_json"):
            try:
                vj = json.loads(cand["vlm_json"])
                if vj.get("confuser_check"):
                    vlm_note = html.escape(str(vj["confuser_check"]))
            except ValueError:
                vlm_note = ""

        gold_frac = details.get("gold_frac", "—")
        oversat = details.get("oversat_frac", "—")
        sampled_tag = " · sampled-neg" if details.get("sampled_negative") else ""
        badge_cls = (
            "badge-pos"
            if verdict == "confirmed_cybercab"
            else ("badge-warn" if verdict == "possible_needs_review" else "badge-muted")
        )

        ctx_block = (
            f'<img class="ctx" src="{ctx_uri}" alt="context {cid}" />'
            if ctx_uri
            else '<div class="missing">No context</div>'
        )
        vlm_block = f'<div class="vlm-note"><b>VLM:</b> {vlm_note}</div>' if vlm_note else ""
        btns = "".join(
            f'<button type="button" class="lbl-btn lbl-{cls}" '
            f'data-cid="{cid}" data-label="{cls}">{label}</button>'
            for cls, label in LABEL_CLASSES
        )
        cards_html.append(
            f"""
            <article class="card" data-cid="{cid}">
              <div class="media">
                <img class="crop" src="{crop_uri}" alt="crop {cid}" />
                {ctx_block}
              </div>
              <div class="meta">
                <div class="title">
                  <strong>Cam {html.escape(cam_id)}</strong> — {loc_name}
                  <span class="badge {badge_cls}">{verdict} ({v_conf_str})</span>
                </div>
                <div class="sub">{ts} · {day_label} · {cand['crop_width']}×{cand['crop_height']}px{sampled_tag}</div>
                <div class="scores">
                  <span>Heuristic: <b>{h_score:.3f}</b></span>
                  <span>Gold%: <b>{gold_frac}</b></span>
                  <span>Oversat%: <b>{oversat}</b></span>
                  <span>YOLO: <b>{y_conf:.2f}</b></span>
                  <span>Emb: <b>{emb_str}</b></span>
                </div>
                {vlm_block}
                <div class="label-row">{btns}</div>
                <div class="id">{cid}</div>
              </div>
            </article>
            """
        )

    body = "\n".join(cards_html) if cards_html else "<p>No candidates found.</p>"
    initial_json = json.dumps(initial_labels)
    classes_json = json.dumps([c for c, _ in LABEL_CLASSES])
    page = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>tesla-osint Review &amp; Labeling Gallery ({len(candidates)} candidates)</title>
  <style>
    body {{ font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 0 24px 32px; background: #0f172a; color: #e2e8f0; }}
    .toolbar {{ position: sticky; top: 0; z-index: 10; background: #0b1220; border-bottom: 1px solid #334155; padding: 12px 0; margin-bottom: 18px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }}
    .toolbar h1 {{ margin: 0; font-size: 18px; }}
    .toolbar-sub {{ color: #94a3b8; font-size: 12px; }}
    .counts {{ display: flex; gap: 8px; flex-wrap: wrap; font-size: 12px; }}
    .pill {{ background: #1e293b; border: 1px solid #334155; border-radius: 999px; padding: 3px 10px; }}
    .actions {{ display: flex; gap: 8px; }}
    .act-btn {{ background: #2563eb; color: #fff; border: none; border-radius: 6px; padding: 7px 12px; font-size: 12px; font-weight: 600; cursor: pointer; }}
    .act-btn.secondary {{ background: #334155; color: #e2e8f0; }}
    .grid {{ display: grid; grid-template-columns: repeat(auto-fill, minmax(520px, 1fr)); gap: 16px; }}
    .card {{ background: #1e293b; border: 2px solid #334155; border-radius: 10px; overflow: hidden; }}
    .card.labeled-tesla_cybercab {{ border-color: #22c55e; }}
    .card.labeled-hard_negative {{ border-color: #f97316; }}
    .card.labeled-unidentifiable {{ border-color: #64748b; }}
    .media {{ display: grid; grid-template-columns: 180px 1fr; gap: 8px; padding: 10px; background: #0b1220; align-items: center; }}
    .crop {{ width: 100%; height: 150px; object-fit: contain; background: #020617; border-radius: 6px; }}
    .ctx {{ width: 100%; height: 150px; object-fit: cover; border-radius: 6px; }}
    .meta {{ padding: 10px 14px 12px; font-size: 13px; }}
    .title {{ display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 4px; flex-wrap: wrap; }}
    .sub {{ color: #94a3b8; font-size: 12px; margin-bottom: 8px; }}
    .scores {{ display: flex; gap: 12px; flex-wrap: wrap; font-size: 12px; color: #cbd5e1; }}
    .vlm-note {{ margin-top: 6px; font-size: 12px; color: #fde68a; background: #1c1917; padding: 6px 8px; border-radius: 6px; }}
    .label-row {{ display: flex; gap: 6px; flex-wrap: wrap; margin-top: 10px; }}
    .lbl-btn {{ background: #0f172a; color: #cbd5e1; border: 1px solid #475569; border-radius: 6px; padding: 5px 9px; font-size: 11px; font-weight: 600; cursor: pointer; }}
    .lbl-btn.active.lbl-tesla_cybercab {{ background: #166534; color: #dcfce7; border-color: #22c55e; }}
    .lbl-btn.active.lbl-hard_negative {{ background: #9a3412; color: #ffedd5; border-color: #f97316; }}
    .lbl-btn.active.lbl-unidentifiable {{ background: #475569; color: #f1f5f9; border-color: #94a3b8; }}
    .id {{ margin-top: 8px; font-family: ui-monospace, monospace; font-size: 11px; color: #64748b; }}
    .badge {{ padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }}
    .badge-pos {{ background: #166534; color: #dcfce7; }}
    .badge-warn {{ background: #92400e; color: #fef3c7; }}
    .badge-muted {{ background: #334155; color: #cbd5e1; }}
  </style>
</head>
<body>
  <div class="toolbar">
    <div>
      <h1>tesla-osint — Review &amp; Labeling Gallery</h1>
      <div class="toolbar-sub">Top {len(candidates)} candidates (VLM hits first). Source: City of Austin Open Data (Austin Transportation &amp; Public Works Department).</div>
    </div>
    <div class="counts" id="counts"></div>
    <div class="actions">
      <button type="button" class="act-btn secondary" id="clearBtn">Clear Local</button>
      <button type="button" class="act-btn" id="downloadBtn">Download labels.json</button>
    </div>
  </div>
  <main class="grid">
    {body}
  </main>
  <script>
    const STORAGE_KEY = "tesla_osint_labels_v1";
    const CLASSES = {classes_json};
    const INITIAL = {initial_json};
    let labels = Object.assign({{}}, INITIAL);
    try {{
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{{}}");
      labels = Object.assign(labels, saved);
    }} catch (_e) {{}}

    function save() {{
      try {{ localStorage.setItem(STORAGE_KEY, JSON.stringify(labels)); }} catch (_e) {{}}
    }}

    function render() {{
      const tally = {{}};
      CLASSES.forEach(c => tally[c] = 0);
      Object.values(labels).forEach(v => {{ if (tally[v] !== undefined) tally[v]++; }});
      const countsEl = document.getElementById("counts");
      countsEl.innerHTML = CLASSES.map(c => `<span class="pill">${{c}}: <b>${{tally[c]}}</b></span>`).join("");

      document.querySelectorAll(".card").forEach(card => {{
        const cid = card.dataset.cid;
        const chosen = labels[cid];
        CLASSES.forEach(c => card.classList.toggle("labeled-" + c, chosen === c));
        card.querySelectorAll(".lbl-btn").forEach(btn => {{
          btn.classList.toggle("active", btn.dataset.label === chosen);
        }});
      }});
    }}

    document.querySelectorAll(".lbl-btn").forEach(btn => {{
      btn.addEventListener("click", () => {{
        const cid = btn.dataset.cid;
        const lbl = btn.dataset.label;
        if (labels[cid] === lbl) {{ delete labels[cid]; }} else {{ labels[cid] = lbl; }}
        save();
        render();
      }});
    }});

    document.getElementById("downloadBtn").addEventListener("click", () => {{
      const blob = new Blob([JSON.stringify(labels, null, 2) + "\\n"], {{ type: "application/json" }});
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "labels.json";
      a.click();
      URL.revokeObjectURL(a.href);
    }});

    document.getElementById("clearBtn").addEventListener("click", () => {{
      labels = {{}};
      save();
      render();
    }});

    render();
  </script>
</body>
</html>
"""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(page, encoding="utf-8")
    return len(candidates)


AL_BUCKET_META: dict[str, tuple[str, str]] = {
    "NIGHT_GLARE_HIT": ("NIGHT / GLARE HIT", "al-night"),
    "BORDERLINE_REVIEW": ("BORDERLINE REVIEW", "al-border"),
    "MODEL_DISAGREEMENT": ("MODEL DISAGREEMENT", "al-qbc"),
    "HARD_NEG_CHECK": ("HARD NEG CHECK", "al-neg"),
}


def select_active_learning_candidates(
    store: StateStore,
    *,
    night_limit: int = 40,
    borderline_limit: int = 24,
    qbc_limit: int = 16,
    hard_neg_limit: int = 10,
    min_crop_dim: int = 56,
    max_per_camera: int = 2,
) -> list[dict[str, Any]]:
    """Select an informative, deduplicated batch of unlabeled candidates across 4 AL buckets."""
    rows = store._conn.execute(
        """
        SELECT c.*, f.captured_at, f.width AS frame_width, f.height AS frame_height,
               f.mean_luma, f.is_daytime, f.local_path AS frame_path
        FROM candidates c
        JOIN frames f ON f.frame_id = c.frame_id
        WHERE c.human_label IS NULL
          AND c.vlm_verdict IS NOT NULL
          AND c.vlm_verdict != 'missing_asset'
          AND MIN(c.crop_width, c.crop_height) >= ?
        """,
        (min_crop_dim,),
    ).fetchall()
    all_rows = [dict(r) for r in rows]

    labeled_pos_cams = {
        str(r[0])
        for r in store._conn.execute(
            "SELECT DISTINCT camera_id FROM candidates WHERE human_label = 'tesla_cybercab'"
        ).fetchall()
    }

    def _quality(r: dict[str, Any]) -> str:
        raw = r.get("vlm_json")
        if not raw:
            return "unknown"
        try:
            return str(json.loads(raw).get("image_quality") or "unknown")
        except ValueError:
            return "unknown"

    seen: set[str] = set()
    selected: list[dict[str, Any]] = []

    def _take(item: dict[str, Any], bucket: str, reason: str) -> None:
        cid = str(item["candidate_id"])
        if cid in seen:
            return
        seen.add(cid)
        enriched = dict(item)
        enriched["al_bucket"] = bucket
        enriched["al_reason"] = reason
        selected.append(enriched)

    def _take_capped(
        pool: list[dict[str, Any]],
        limit: int,
        bucket: str,
        reason_fn: Any,
        cam_taken: dict[str, int] | None = None,
    ) -> None:
        if limit <= 0:
            return
        counts = cam_taken if cam_taken is not None else {}
        taken = 0
        for r in pool:
            if taken >= limit:
                break
            cid = str(r["candidate_id"])
            if cid in seen:
                continue
            cam_id = str(r.get("camera_id"))
            if max_per_camera > 0 and counts.get(cam_id, 0) >= max_per_camera:
                continue
            counts[cam_id] = counts.get(cam_id, 0) + 1
            _take(r, bucket, reason_fn(r))
            taken += 1

    # 1. Night / dusk / night_glare hits (confirmed first, newest first, camera-capped)
    night_pool = [
        r
        for r in all_rows
        if r.get("vlm_verdict") in {"confirmed_cybercab", "possible_needs_review"}
        and (not bool(r.get("is_daytime", 1)) or _quality(r) == "night_glare")
    ]
    night_pool.sort(
        key=lambda r: (
            0 if r.get("vlm_verdict") == "confirmed_cybercab" else 1,
            -float(r.get("captured_at") or 0.0),
        )
    )
    _take_capped(
        night_pool,
        night_limit,
        "NIGHT_GLARE_HIT",
        lambda r: (
            "night frame"
            if not bool(r.get("is_daytime", 1))
            else f"day frame, {_quality(r)}"
        ),
    )

    # 2. Borderline / blurry / low-confidence hits (lowest confidence first, camera-capped)
    border_pool = [
        r
        for r in all_rows
        if str(r["candidate_id"]) not in seen
        and (
            r.get("vlm_verdict") == "possible_needs_review"
            or (
                r.get("vlm_verdict") == "confirmed_cybercab"
                and (
                    float(r.get("vlm_confidence") or 0.0) < 0.95
                    or _quality(r) in {"blurry", "occluded"}
                )
            )
        )
    ]
    border_pool.sort(key=lambda r: float(r.get("vlm_confidence") or 0.0))
    _take_capped(
        border_pool,
        borderline_limit,
        "BORDERLINE_REVIEW",
        lambda r: f"vlm={float(r.get('vlm_confidence') or 0.0):.2f}, q={_quality(r)}",
    )

    # 3. Model disagreement (QBC) on daytime clear confirmed hits across unseen cameras
    qbc_pool = [
        r
        for r in all_rows
        if str(r["candidate_id"]) not in seen
        and r.get("vlm_verdict") == "confirmed_cybercab"
        and bool(r.get("is_daytime", 1))
        and _quality(r) == "clear"
    ]
    qbc_pool.sort(
        key=lambda r: (
            0 if r.get("embedding_score") is not None else 1,
            float(r["embedding_score"]) if r.get("embedding_score") is not None else 1.0,
            0 if str(r.get("camera_id")) not in labeled_pos_cams else 1,
            float(r.get("vlm_confidence") or 1.0),
        )
    )
    _take_capped(
        qbc_pool,
        qbc_limit,
        "MODEL_DISAGREEMENT",
        lambda r: (
            f"DINOv2={float(r['embedding_score']):.2f} vs VLM hit · "
            f"{'unseen cam' if str(r.get('camera_id')) not in labeled_pos_cams else 'seen cam'}"
            if r.get("embedding_score") is not None
            else (
                "clear hit · "
                f"{'unseen cam' if str(r.get('camera_id')) not in labeled_pos_cams else 'seen cam'}"
            )
        ),
    )

    # 4. Hard negative check (50% night, 50% day highest Stage-2 DINOv2 / heuristic, camera-capped)
    def _neg_rank(r: dict[str, Any]) -> float:
        emb = r.get("embedding_score")
        return float(emb) if emb is not None else float(r.get("heuristic_score") or 0.0)

    half_neg = hard_neg_limit // 2
    neg_cam_taken: dict[str, int] = {}
    night_neg_pool = [
        r
        for r in all_rows
        if str(r["candidate_id"]) not in seen
        and r.get("vlm_verdict") == "not_cybercab"
        and not bool(r.get("is_daytime", 1))
    ]
    night_neg_pool.sort(key=_neg_rank, reverse=True)
    _take_capped(
        night_neg_pool,
        half_neg,
        "HARD_NEG_CHECK",
        lambda r: (
            f"night not_cybercab DINOv2={float(r['embedding_score']):.2f}"
            if r.get("embedding_score") is not None
            else f"night not_cybercab h={float(r['heuristic_score']):.2f}"
        ),
        cam_taken=neg_cam_taken,
    )

    day_neg_rem = hard_neg_limit - sum(1 for s in selected if s["al_bucket"] == "HARD_NEG_CHECK")
    day_neg_pool = [
        r
        for r in all_rows
        if str(r["candidate_id"]) not in seen
        and r.get("vlm_verdict") == "not_cybercab"
        and bool(r.get("is_daytime", 1))
    ]
    day_neg_pool.sort(key=_neg_rank, reverse=True)
    _take_capped(
        day_neg_pool,
        day_neg_rem,
        "HARD_NEG_CHECK",
        lambda r: (
            f"day not_cybercab DINOv2={float(r['embedding_score']):.2f}"
            if r.get("embedding_score") is not None
            else f"day not_cybercab h={float(r['heuristic_score']):.2f}"
        ),
        cam_taken=neg_cam_taken,
    )

    return selected


def generate_active_learning_html(
    store: StateStore,
    output_path: Path,
    *,
    cameras: list[CameraRecord] | None = None,
    candidates: list[dict[str, Any]] | None = None,
    gcs_bucket: str | None = None,
    title: str = "tesla-osint — Active Learning + Evening Batch",
    storage_key: str = "tesla_osint_labels_batch2_v1",
    download_filename: str = "labels.json",
) -> dict[str, Any]:
    """Build a self-contained HTML labeling gallery tagged by active-learning bucket."""
    cam_map = {c.camera_id: c.location_name for c in (cameras or [])}
    selected = (
        select_active_learning_candidates(store) if candidates is None else list(candidates)
    )

    if gcs_bucket and selected:
        missing_items: list[tuple[str, Path]] = []
        for cand in selected:
            cid_raw = str(cand["candidate_id"])
            crop_p = Path(str(cand["crop_path"]))
            if not crop_p.exists():
                missing_items.append((f"crops/{cid_raw}.jpg", crop_p))
            ctx_str = cand.get("context_path")
            if ctx_str and not Path(str(ctx_str)).exists():
                missing_items.append((f"context/{cid_raw}.jpg", Path(str(ctx_str))))
        if missing_items:
            download_batch_if_configured(gcs_bucket, missing_items)

    bucket_counts: dict[str, int] = {}
    cards_html: list[str] = []
    for cand in selected:
        cid_raw = str(cand["candidate_id"])
        cid = html.escape(cid_raw)
        bucket = str(cand.get("al_bucket") or "BORDERLINE_REVIEW")
        bucket_counts[bucket] = bucket_counts.get(bucket, 0) + 1
        bucket_label, bucket_cls = AL_BUCKET_META.get(bucket, (bucket, "al-border"))
        al_reason = html.escape(str(cand.get("al_reason") or ""))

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

        vlm_note = ""
        demoted = ""
        if cand.get("vlm_json"):
            try:
                vj = json.loads(cand["vlm_json"])
                if vj.get("confuser_check"):
                    vlm_note = html.escape(str(vj["confuser_check"]))
                if vj.get("demoted_reason"):
                    demoted = f" · gate:{html.escape(str(vj['demoted_reason']))}"
            except ValueError:
                pass

        badge_cls = (
            "badge-pos"
            if verdict == "confirmed_cybercab"
            else ("badge-warn" if verdict == "possible_needs_review" else "badge-muted")
        )
        ctx_block = (
            f'<img class="ctx" src="{ctx_uri}" alt="context {cid}" />'
            if ctx_uri
            else '<div class="missing">No context</div>'
        )
        crop_block = (
            f'<img class="crop" src="{crop_uri}" alt="crop {cid}" />'
            if crop_uri
            else '<div class="missing">Missing crop</div>'
        )
        vlm_block = f'<div class="vlm-note"><b>VLM:</b> {vlm_note}</div>' if vlm_note else ""
        btns = "".join(
            f'<button type="button" class="lbl-btn lbl-{cls}" '
            f'data-cid="{cid}" data-label="{cls}">{label}</button>'
            for cls, label in LABEL_CLASSES
        )
        cards_html.append(
            f"""
            <article class="card" data-cid="{cid}" data-bucket="{html.escape(bucket)}">
              <div class="bucket-bar {bucket_cls}">
                <span>{bucket_label}</span>
                <span class="bucket-reason">{al_reason}{demoted}</span>
              </div>
              <div class="media">
                {crop_block}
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
                  <span>YOLO: <b>{y_conf:.2f}</b></span>
                  <span>DINOv2: <b>{emb_str}</b></span>
                </div>
                {vlm_block}
                <div class="label-row">{btns}</div>
                <div class="id">{cid}</div>
              </div>
            </article>
            """
        )

    bucket_pills = "".join(
        f'<span class="pill">{html.escape(AL_BUCKET_META.get(k, (k, ""))[0])}: <b>{v}</b></span>'
        for k, v in bucket_counts.items()
    )
    body = "\n".join(cards_html) if cards_html else "<p>No active-learning candidates found.</p>"
    classes_json = json.dumps([c for c, _ in LABEL_CLASSES])
    page = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>{html.escape(title)} ({len(selected)} candidates)</title>
  <style>
    body {{ font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 0 24px 32px; background: #0f172a; color: #e2e8f0; }}
    .toolbar {{ position: sticky; top: 0; z-index: 10; background: #0b1220; border-bottom: 1px solid #334155; padding: 12px 0; margin-bottom: 18px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }}
    .toolbar h1 {{ margin: 0; font-size: 18px; }}
    .toolbar-sub {{ color: #94a3b8; font-size: 12px; }}
    .counts {{ display: flex; gap: 6px; flex-wrap: wrap; font-size: 11px; }}
    .pill {{ background: #1e293b; border: 1px solid #334155; border-radius: 999px; padding: 3px 9px; }}
    .actions {{ display: flex; gap: 8px; }}
    .act-btn {{ background: #2563eb; color: #fff; border: none; border-radius: 6px; padding: 7px 12px; font-size: 12px; font-weight: 600; cursor: pointer; }}
    .act-btn.secondary {{ background: #334155; color: #e2e8f0; }}
    .grid {{ display: grid; grid-template-columns: repeat(auto-fill, minmax(520px, 1fr)); gap: 16px; }}
    .card {{ background: #1e293b; border: 2px solid #334155; border-radius: 10px; overflow: hidden; }}
    .card.labeled-tesla_cybercab {{ border-color: #22c55e; }}
    .card.labeled-hard_negative {{ border-color: #f97316; }}
    .card.labeled-unidentifiable {{ border-color: #64748b; }}
    .bucket-bar {{ display: flex; justify-content: space-between; gap: 8px; padding: 5px 12px; font-size: 11px; font-weight: 700; letter-spacing: 0.02em; }}
    .bucket-reason {{ font-weight: 400; opacity: 0.9; }}
    .al-night {{ background: #312e81; color: #e0e7ff; }}
    .al-border {{ background: #78350f; color: #fef3c7; }}
    .al-qbc {{ background: #0c4a6e; color: #e0f2fe; }}
    .al-neg {{ background: #7c2d12; color: #ffedd5; }}
    .media {{ display: grid; grid-template-columns: 180px 1fr; gap: 8px; padding: 10px; background: #0b1220; align-items: center; }}
    .crop {{ width: 100%; height: 150px; object-fit: contain; background: #020617; border-radius: 6px; }}
    .ctx {{ width: 100%; height: 150px; object-fit: cover; border-radius: 6px; }}
    .missing {{ height: 150px; display: flex; align-items: center; justify-content: center; background: #020617; color: #64748b; font-size: 12px; border-radius: 6px; }}
    .meta {{ padding: 10px 14px 12px; font-size: 13px; }}
    .title {{ display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 4px; flex-wrap: wrap; }}
    .sub {{ color: #94a3b8; font-size: 12px; margin-bottom: 8px; }}
    .scores {{ display: flex; gap: 12px; flex-wrap: wrap; font-size: 12px; color: #cbd5e1; }}
    .vlm-note {{ margin-top: 6px; font-size: 12px; color: #fde68a; background: #1c1917; padding: 6px 8px; border-radius: 6px; }}
    .label-row {{ display: flex; gap: 6px; flex-wrap: wrap; margin-top: 10px; }}
    .lbl-btn {{ background: #0f172a; color: #cbd5e1; border: 1px solid #475569; border-radius: 6px; padding: 5px 9px; font-size: 11px; font-weight: 600; cursor: pointer; }}
    .lbl-btn.active.lbl-tesla_cybercab {{ background: #166534; color: #dcfce7; border-color: #22c55e; }}
    .lbl-btn.active.lbl-hard_negative {{ background: #9a3412; color: #ffedd5; border-color: #f97316; }}
    .lbl-btn.active.lbl-unidentifiable {{ background: #475569; color: #f1f5f9; border-color: #94a3b8; }}
    .id {{ margin-top: 8px; font-family: ui-monospace, monospace; font-size: 11px; color: #64748b; }}
    .badge {{ padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }}
    .badge-pos {{ background: #166534; color: #dcfce7; }}
    .badge-warn {{ background: #92400e; color: #fef3c7; }}
    .badge-muted {{ background: #334155; color: #cbd5e1; }}
  </style>
</head>
<body>
  <div class="toolbar">
    <div>
      <h1>{html.escape(title)} ({len(selected)} cards)</h1>
      <div class="toolbar-sub">Label ONLY the cropped/boxed vehicle · 3 classes: Cybercab / Hard Neg / Unidentifiable · Source: City of Austin Open Data (Austin Transportation &amp; Public Works Department).</div>
      <div class="counts" style="margin-top:6px;">{bucket_pills}</div>
    </div>
    <div class="counts" id="counts"></div>
    <div class="actions">
      <button type="button" class="act-btn secondary" id="clearBtn">Clear Local</button>
      <button type="button" class="act-btn" id="downloadBtn">Download {html.escape(download_filename)}</button>
    </div>
  </div>
  <main class="grid">
    {body}
  </main>
  <script>
    const STORAGE_KEY = {json.dumps(storage_key)};
    const DOWNLOAD_NAME = {json.dumps(download_filename)};
    const CLASSES = {classes_json};
    let labels = {{}};
    try {{
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{{}}");
      labels = Object.assign({{}}, saved);
    }} catch (_e) {{}}

    function save() {{
      try {{ localStorage.setItem(STORAGE_KEY, JSON.stringify(labels)); }} catch (_e) {{}}
    }}

    function render() {{
      const tally = {{}};
      CLASSES.forEach(c => tally[c] = 0);
      Object.values(labels).forEach(v => {{ if (tally[v] !== undefined) tally[v]++; }});
      const done = Object.keys(labels).length;
      document.getElementById("counts").innerHTML =
        `<span class="pill">labeled: <b>${{done}}/{len(selected)}</b></span>` +
        CLASSES.map(c => `<span class="pill">${{c}}: <b>${{tally[c]}}</b></span>`).join("");

      document.querySelectorAll(".card").forEach(card => {{
        const cid = card.dataset.cid;
        const chosen = labels[cid];
        CLASSES.forEach(c => card.classList.toggle("labeled-" + c, chosen === c));
        card.querySelectorAll(".lbl-btn").forEach(btn => {{
          btn.classList.toggle("active", btn.dataset.label === chosen);
        }});
      }});
    }}

    document.querySelectorAll(".lbl-btn").forEach(btn => {{
      btn.addEventListener("click", () => {{
        const cid = btn.dataset.cid;
        const lbl = btn.dataset.label;
        if (labels[cid] === lbl) {{ delete labels[cid]; }} else {{ labels[cid] = lbl; }}
        save();
        render();
      }});
    }});

    document.getElementById("downloadBtn").addEventListener("click", () => {{
      const blob = new Blob([JSON.stringify(labels, null, 2) + "\\n"], {{ type: "application/json" }});
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = DOWNLOAD_NAME;
      a.click();
      URL.revokeObjectURL(a.href);
    }});

    document.getElementById("clearBtn").addEventListener("click", () => {{
      labels = {{}};
      save();
      render();
    }});

    render();
  </script>
</body>
</html>
"""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(page, encoding="utf-8")
    return {
        "total": len(selected),
        "buckets": bucket_counts,
        "candidate_ids": [str(c["candidate_id"]) for c in selected],
    }
