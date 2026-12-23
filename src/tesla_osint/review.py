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
    ("tesla_other", "Tesla Other"),
    ("waymo", "Waymo"),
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
    .card.labeled-tesla_other {{ border-color: #38bdf8; }}
    .card.labeled-waymo {{ border-color: #a855f7; }}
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
    .lbl-btn.active.lbl-tesla_other {{ background: #075985; color: #e0f2fe; border-color: #38bdf8; }}
    .lbl-btn.active.lbl-waymo {{ background: #581c87; color: #f3e8ff; border-color: #a855f7; }}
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
