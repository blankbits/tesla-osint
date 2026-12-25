"""Stage-3 dual-image VLM verifier supporting Google Gemini and Anthropic Claude."""

from __future__ import annotations

import base64
import json
import os
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator

from tesla_osint.config import Settings
from tesla_osint.storage import (
    StateStore,
    download_batch_if_configured,
    upload_batch_if_configured,
)

SYSTEM_PROMPT = """You are an expert vehicle analyst inspecting low-resolution public traffic camera crops from Austin, Texas to detect the 2026 Tesla Cybercab (purpose-built 2-seat autonomous robotaxi).

Base-rate rule:
- In this Austin CCTV feed, >98% of candidates are NOT Cybercabs. Default to skepticism; require clear positive evidence rather than merely ruling out one confuser.

Positive visual cues for Tesla Cybercab:
- Compact 2-seat teardrop/fastback proportions (visibly shorter than a Model 3 or Model Y).
- Signature metallic gold/champagne paint paired with large solid gold/champagne aero wheel covers.
- Solid sloping rear hatch with NO rear window.
- Production units lack side mirrors (early test units occasionally had mirrors).
- Narrow full-width front light bar (may glow RGB during pickup) and full-width rear light bar with split high-mount brake light.
- NO roof LiDAR dome or sensor rack.

Additional nighttime / dusk Austin CCTV rules (HIGH false-positive risk):
- Under streetlamps or dusk lighting, tinted rear windows often look solid black and ordinary silver, white, or tan sedans/SUVs look warm gold.
- NEVER classify a nighttime, dusk, or glare-heavy vehicle as "confirmed_cybercab" solely from a horizontal red taillight bar or dark rear hatch.
- At night, require unmistakable compact 2-seat teardrop fastback proportions AND clearly visible gold/champagne body panels or giant solid aero wheel covers.
- If glare, darkness, blur, occlusion, or small crop size (<56px) hides those Cybercab-specific cues, return "possible_needs_review" or "unidentifiable" — NEVER "confirmed_cybercab".

Common hard negatives to EXCLUDE:
- Tesla Model Y (Juniper refresh has a light bar but is a taller 4-door SUV with rear glass and side mirrors).
- Tesla Model 3 (4-door sedan with rear glass and side mirrors).
- Tesla Cybertruck (large angular stainless-steel pickup).
- Waymo Jaguar I-PACE (white SUV with prominent spinning roof LiDAR dome).
- Nighttime light-bar confusers: Hyundai Ioniq 6 / Elantra / Sonata, Kia EV6 / K5, Dodge Charger / Durango, Porsche / Audi / Lincoln rear light bars, and amber-lit silver/tan sedans or SUVs.
- 2023+ Toyota Prius, Lucid Air, or sunlit beige/gold/bronze consumer cars.

Always fill out observed_cues and confuser_check BEFORE deciding verdict.
If the vehicle is too small, blurry, dark, or occluded to identify reliably, return verdict="unidentifiable".
Respond strictly with a JSON object matching the requested schema."""

ESCALATE_SYSTEM_ADDENDUM = """Adversarial second-pass review:
A fast screener flagged this crop as a possible Tesla Cybercab. Your job is to TRY TO DISPROVE IT.
Look carefully for:
1. Four doors, a rear C-pillar window, or a tinted rear glass pane that only looks solid in shadow/night lighting.
2. Ordinary sedan, hatchback, or SUV ride height / length (Model 3, Model Y Juniper, Prius, Ioniq 6, EV6, Charger, SUV).
3. Non-gold paint (silver, gray, white, tan, beige) tinted warm by streetlights or low sun.
4. Missing giant flat solid aero wheel covers or presence of standard spoked wheels / visible side mirrors.
5. Glare, motion blur, occlusion, or low resolution making positive identification unreliable.

Only return verdict="confirmed_cybercab" if the Cybercab identity is unmistakable even under hostile scrutiny. Otherwise return "not_cybercab", "possible_needs_review", or "unidentifiable"."""

USER_PROMPT_TEMPLATE = """Inspect the candidate vehicle shown in the images.
- Image 1: Padded crop of the candidate vehicle (camera_id={camera_id}, day={is_daytime}, yolo_conf={yolo_conf:.2f}, heuristic={heuristic_score:.2f}).
- Image 2 (if provided): Full intersection context with the candidate boxed in magenta.

Return ONLY valid JSON with keys:
- observed_cues: list of concrete visual features visible in the crop
- confuser_check: short comparison against Model Y Juniper, Model 3, Prius, and Waymo
- image_quality: one of ["clear", "blurry", "occluded", "night_glare"]
- verdict: one of ["confirmed_cybercab", "possible_needs_review", "not_cybercab", "unidentifiable"]
- confidence: float between 0.0 and 1.0
- plate_boxes: list of [ymin, xmin, ymax, xmax] integer bounding boxes (0..1000 in Image 1 crop coordinates) tightly enclosing any visible front or rear license plate on the target vehicle, or [] if no license plate is visible (e.g. pure side profile)."""


def sanitize_plate_boxes(raw_boxes: Any) -> list[list[int]]:
    """Clamp [ymin, xmin, ymax, xmax] boxes to 0..1000 and reject degenerate or whole-car boxes."""
    if not isinstance(raw_boxes, list):
        return []
    out: list[list[int]] = []
    for box in raw_boxes:
        if not isinstance(box, (list, tuple)) or len(box) != 4:
            continue
        try:
            vals = [int(round(float(v))) for v in box]
        except (TypeError, ValueError):
            continue
        y1 = max(0, min(1000, vals[0]))
        x1 = max(0, min(1000, vals[1]))
        y2 = max(0, min(1000, vals[2]))
        x2 = max(0, min(1000, vals[3]))
        bw = x2 - x1
        bh = y2 - y1
        if bw < 8 or bh < 6 or bw > 450 or bh > 350:
            continue
        out.append([y1, x1, y2, x2])
        if len(out) >= 2:
            break
    return out


class PlateBoxesResult(BaseModel):
    """Lightweight schema for backfilling tight license plate boxes on existing crops."""

    plate_boxes: list[list[int]] = Field(default_factory=list)

    @field_validator("plate_boxes", mode="before")
    @classmethod
    def _clean_boxes(cls, v: Any) -> list[list[int]]:
        return sanitize_plate_boxes(v)


class VerificationResult(BaseModel):
    """Structured observe-then-decide output schema for Stage-3 VLM verification."""

    observed_cues: list[str] = Field(default_factory=list)
    confuser_check: str
    image_quality: Literal["clear", "blurry", "occluded", "night_glare"]
    verdict: Literal[
        "confirmed_cybercab", "possible_needs_review", "not_cybercab", "unidentifiable"
    ]
    confidence: float = Field(ge=0.0, le=1.0)
    plate_boxes: list[list[int]] = Field(default_factory=list)

    @field_validator("plate_boxes", mode="before")
    @classmethod
    def _clean_boxes(cls, v: Any) -> list[list[int]]:
        return sanitize_plate_boxes(v)


def parse_verification_json(raw_text: str) -> VerificationResult:
    """Parse JSON (including markdown-fenced JSON) into VerificationResult."""
    text = raw_text.strip()
    fence = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", text, flags=re.DOTALL)
    if fence:
        text = fence.group(1)
    else:
        brace_start = text.find("{")
        brace_end = text.rfind("}")
        if brace_start != -1 and brace_end > brace_start:
            text = text[brace_start : brace_end + 1]
    data = json.loads(text)
    return VerificationResult.model_validate(data)


def format_exemplar_label(stem: str) -> str:
    """Format clear positive/negative few-shot label from exemplar filename stem."""
    low = stem.lower()
    if low.startswith("cybercab"):
        return f"Positive exemplar — CONFIRMED Tesla Cybercab ({stem}):"
    if low.startswith("neg"):
        return f"Negative exemplar — NOT a Cybercab ({stem}):"
    return f"Exemplar ({stem}):"


def load_exemplars(exemplar_dir: Path | None) -> list[tuple[str, Path]]:
    """Load optional few-shot exemplar crops from assets/exemplars/."""
    if exemplar_dir is None or not exemplar_dir.exists():
        return []
    out: list[tuple[str, Path]] = []
    for p in sorted(exemplar_dir.iterdir()):
        if p.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}:
            out.append((p.stem, p))
    return out


def build_verification_prompt(candidate: dict[str, Any]) -> str:
    return USER_PROMPT_TEMPLATE.format(
        camera_id=candidate["camera_id"],
        is_daytime=bool(candidate.get("is_daytime", 1)),
        yolo_conf=float(candidate.get("yolo_conf", 0.0)),
        heuristic_score=float(candidate.get("heuristic_score", 0.0)),
    )


def _image_to_b64(path: Path) -> str:
    return base64.b64encode(path.read_bytes()).decode("ascii")


def _make_gemini_client(settings: Settings) -> Any:
    from google import genai

    use_vertex = bool(os.getenv("GOOGLE_GENAI_USE_VERTEXAI")) or not os.getenv("GEMINI_API_KEY")
    if use_vertex:
        return genai.Client(
            vertexai=True,
            project=settings.gcp_project,
            location=settings.vertex_location,
        )
    return genai.Client()


_GEMINI_CACHE_LOCK = threading.Lock()
_GEMINI_CACHES: dict[tuple[str, str, tuple[str, ...]], tuple[str, float]] = {}
_GEMINI_CACHE_DISABLED: set[tuple[str, str, tuple[str, ...]]] = set()
_GEMINI_CACHE_LAST_ERROR: dict[tuple[str, str, tuple[str, ...]], str] = {}


def _cache_key(
    model_name: str,
    system_prompt: str,
    exemplars: list[tuple[str, Path]] | None,
) -> tuple[str, str, tuple[str, ...]]:
    stems = tuple(f"{stem}:{p.stat().st_size}" if p.exists() else stem for stem, p in (exemplars or []))
    return (model_name, str(hash(system_prompt)), stems)


def _get_or_create_gemini_cache(
    client: Any,
    model_name: str,
    system_prompt: str,
    exemplars: list[tuple[str, Path]] | None,
    ttl_sec: int = 3600,
) -> str | None:
    """Create or reuse a Vertex AI context cache for static system instructions + exemplars."""
    if not exemplars or not hasattr(client, "caches"):
        return None
    from google.genai import types

    key = _cache_key(model_name, system_prompt, exemplars)
    now = time.monotonic()
    with _GEMINI_CACHE_LOCK:
        if key in _GEMINI_CACHE_DISABLED:
            return None
        cached = _GEMINI_CACHES.get(key)
        if cached and (cached[1] - now) > 300.0:
            return cached[0]

    exemplar_parts: list[Any] = []
    for stem, ex_path in exemplars:
        exemplar_parts.append(format_exemplar_label(stem))
        exemplar_parts.append(types.Part.from_bytes(data=ex_path.read_bytes(), mime_type="image/jpeg"))

    try:
        cache = client.caches.create(
            model=model_name,
            config=types.CreateCachedContentConfig(
                system_instruction=system_prompt,
                contents=exemplar_parts,
                ttl=f"{ttl_sec}s",
            ),
        )
        cache_name = getattr(cache, "name", None)
        if not cache_name:
            with _GEMINI_CACHE_LOCK:
                _GEMINI_CACHE_LAST_ERROR[key] = "Empty cache name returned"
                _GEMINI_CACHE_DISABLED.add(key)
            return None
        with _GEMINI_CACHE_LOCK:
            _GEMINI_CACHE_LAST_ERROR.pop(key, None)
            _GEMINI_CACHES[key] = (str(cache_name), time.monotonic() + float(ttl_sec))
        return str(cache_name)
    except Exception as exc:
        with _GEMINI_CACHE_LOCK:
            _GEMINI_CACHE_LAST_ERROR[key] = f"{type(exc).__name__}: {str(exc)[:200]}"
            _GEMINI_CACHE_DISABLED.add(key)
        return None


def get_gemini_cache_status(
    model_name: str,
    system_prompt: str,
    exemplars: list[tuple[str, Path]] | None,
) -> dict[str, Any]:
    """Return current context-cache state and any last error for cycle manifest telemetry."""
    key = _cache_key(model_name, system_prompt, exemplars)
    with _GEMINI_CACHE_LOCK:
        cached = _GEMINI_CACHES.get(key)
        err = _GEMINI_CACHE_LAST_ERROR.get(key)
        disabled = key in _GEMINI_CACHE_DISABLED
    return {
        "active": bool(cached and (cached[1] - time.monotonic()) > 0.0),
        "disabled": disabled,
        "error": err,
    }


def _evict_gemini_cache(
    model_name: str,
    system_prompt: str,
    exemplars: list[tuple[str, Path]] | None,
) -> None:
    key = _cache_key(model_name, system_prompt, exemplars)
    with _GEMINI_CACHE_LOCK:
        _GEMINI_CACHES.pop(key, None)


def verify_with_gemini(
    candidate: dict[str, Any],
    settings: Settings,
    *,
    model: str | None = None,
    exemplars: list[tuple[str, Path]] | None = None,
    client: Any = None,
    system_prompt: str = SYSTEM_PROMPT,
    cached_content: str | None = None,
) -> VerificationResult:
    """Verify a candidate crop using Google Gemini (google-genai SDK)."""
    from google.genai import types

    if client is None:
        client = _make_gemini_client(settings)

    active_model = model or settings.gemini_screen_model
    crop_path = Path(candidate["crop_path"])
    crop_part = types.Part.from_bytes(data=crop_path.read_bytes(), mime_type="image/jpeg")
    ctx_path_str = candidate.get("context_path")
    ctx_part = (
        types.Part.from_bytes(data=Path(ctx_path_str).read_bytes(), mime_type="image/jpeg")
        if ctx_path_str and Path(ctx_path_str).exists()
        else None
    )
    prompt_text = build_verification_prompt(candidate)

    if cached_content:
        cached_contents: list[Any] = [prompt_text, crop_part]
        if ctx_part is not None:
            cached_contents.append(ctx_part)
        try:
            resp = client.models.generate_content(
                model=active_model,
                contents=cached_contents,
                config=types.GenerateContentConfig(
                    cached_content=cached_content,
                    response_mime_type="application/json",
                    response_schema=VerificationResult,
                    temperature=0.0,
                ),
            )
            return parse_verification_json(resp.text or "{}")
        except Exception:
            _evict_gemini_cache(active_model, system_prompt, exemplars)

    contents: list[Any] = []
    for stem, ex_path in exemplars or []:
        contents.append(format_exemplar_label(stem))
        contents.append(types.Part.from_bytes(data=ex_path.read_bytes(), mime_type="image/jpeg"))

    contents.append(prompt_text)
    contents.append(crop_part)
    if ctx_part is not None:
        contents.append(ctx_part)

    resp = client.models.generate_content(
        model=active_model,
        contents=contents,
        config=types.GenerateContentConfig(
            system_instruction=system_prompt,
            response_mime_type="application/json",
            response_schema=VerificationResult,
            temperature=0.0,
        ),
    )
    return parse_verification_json(resp.text or "{}")


def verify_with_anthropic(
    candidate: dict[str, Any],
    settings: Settings,
    *,
    model: str | None = None,
    exemplars: list[tuple[str, Path]] | None = None,
    client: Any = None,
) -> VerificationResult:
    """Verify a candidate crop using Anthropic Claude with prompt caching."""
    import anthropic

    if client is None:
        client = anthropic.Anthropic()

    system_blocks: list[dict[str, Any]] = [
        {
            "type": "text",
            "text": SYSTEM_PROMPT,
            "cache_control": {"type": "ephemeral"},
        }
    ]

    user_content: list[dict[str, Any]] = []
    for stem, ex_path in exemplars or []:
        user_content.append({"type": "text", "text": format_exemplar_label(stem)})
        user_content.append(
            {
                "type": "image",
                "source": {
                    "type": "base64",
                    "media_type": "image/jpeg",
                    "data": _image_to_b64(ex_path),
                },
            }
        )
    if user_content:
        user_content[-1]["cache_control"] = {"type": "ephemeral"}

    user_content.append({"type": "text", "text": build_verification_prompt(candidate)})
    crop_path = Path(candidate["crop_path"])
    user_content.append(
        {
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": "image/jpeg",
                "data": _image_to_b64(crop_path),
            },
        }
    )

    ctx_path_str = candidate.get("context_path")
    if ctx_path_str and Path(ctx_path_str).exists():
        user_content.append(
            {
                "type": "image",
                "source": {
                    "type": "base64",
                    "media_type": "image/jpeg",
                    "data": _image_to_b64(Path(ctx_path_str)),
                },
            }
        )

    msg = client.messages.create(
        model=model or settings.anthropic_screen_model,
        max_tokens=512,
        temperature=0.0,
        system=system_blocks,
        messages=[{"role": "user", "content": user_content}],
    )
    text_parts = [block.text for block in msg.content if getattr(block, "type", "") == "text"]
    return parse_verification_json("\n".join(text_parts))


def verify_dry_run(candidate: dict[str, Any]) -> dict[str, Any]:
    """Build exact request metadata without calling any external VLM API."""
    prompt = build_verification_prompt(candidate)
    crop_path = Path(candidate["crop_path"])
    ctx_path = Path(candidate["context_path"]) if candidate.get("context_path") else None
    return {
        "mode": "dry-run",
        "candidate_id": candidate["candidate_id"],
        "camera_id": candidate["camera_id"],
        "system_prompt_chars": len(SYSTEM_PROMPT),
        "user_prompt": prompt,
        "crop_exists": crop_path.exists(),
        "crop_bytes": crop_path.stat().st_size if crop_path.exists() else 0,
        "context_exists": bool(ctx_path and ctx_path.exists()),
        "schema_fields": list(VerificationResult.model_fields.keys()),
    }


def apply_confirmation_gate(
    res: VerificationResult,
    candidate: dict[str, Any],
    settings: Settings,
) -> tuple[str, dict[str, Any]]:
    """Enforce strict quality, size, and confidence thresholds on confirmed_cybercab verdicts."""
    payload = res.model_dump()
    payload["plate_boxes"] = sanitize_plate_boxes(res.plate_boxes)
    payload["plate_boxes_checked"] = True
    if res.verdict != "confirmed_cybercab":
        return res.verdict, payload

    crop_w = int(candidate.get("crop_width") or 0)
    crop_h = int(candidate.get("crop_height") or 0)
    reason: str | None = None

    if min(crop_w, crop_h) < settings.confirm_min_crop_dim:
        reason = "small_crop"
    elif res.image_quality in {"blurry", "occluded"}:
        reason = f"quality_{res.image_quality}"
    elif not bool(candidate.get("is_daytime", 1)) or res.image_quality == "night_glare":
        if res.confidence < settings.confirm_min_vlm_conf_night:
            reason = "night_conf_below_threshold"
    elif res.confidence < settings.confirm_min_vlm_conf_day:
        reason = "day_conf_below_threshold"

    if reason is not None:
        payload["raw_verdict"] = "confirmed_cybercab"
        payload["verdict"] = "possible_needs_review"
        payload["demoted_reason"] = reason
        return "possible_needs_review", payload

    return "confirmed_cybercab", payload


def regate_unlabeled_hits(store: StateStore, settings: Settings) -> dict[str, Any]:
    """Re-apply the strict confirmation gate to existing unlabeled confirmed_cybercab rows."""
    rows = store._conn.execute(
        """
        SELECT c.candidate_id, c.crop_width, c.crop_height, c.vlm_confidence, c.vlm_json,
               f.is_daytime
        FROM candidates c
        JOIN frames f ON f.frame_id = c.frame_id
        WHERE c.vlm_verdict = 'confirmed_cybercab'
          AND c.human_label IS NULL
        """
    ).fetchall()

    checked = 0
    kept = 0
    demoted = 0
    reasons: dict[str, int] = {}

    for row in rows:
        raw_json = row["vlm_json"]
        if not raw_json:
            continue
        try:
            orig_payload = json.loads(raw_json)
            res = VerificationResult.model_validate(orig_payload)
        except Exception:
            continue

        checked += 1
        cand_info = {
            "crop_width": row["crop_width"],
            "crop_height": row["crop_height"],
            "is_daytime": row["is_daytime"],
        }
        verdict, gated_payload = apply_confirmation_gate(res, cand_info, settings)
        if verdict == "confirmed_cybercab":
            kept += 1
            continue

        merged = dict(orig_payload)
        merged["raw_verdict"] = gated_payload.get("raw_verdict", "confirmed_cybercab")
        merged["verdict"] = verdict
        merged["demoted_reason"] = gated_payload.get("demoted_reason", "gate_failed")
        store.update_candidate_vlm(
            candidate_id=str(row["candidate_id"]),
            verdict=verdict,
            confidence=float(row["vlm_confidence"] or res.confidence),
            payload=merged,
        )
        demoted += 1
        rk = str(merged["demoted_reason"])
        reasons[rk] = reasons.get(rk, 0) + 1

    return {
        "checked": checked,
        "kept_confirmed": kept,
        "demoted_to_review": demoted,
        "reasons": reasons,
    }


def run_verification_batch(
    settings: Settings,
    store: StateStore,
    *,
    provider: Literal["gemini", "anthropic", "dry-run"] = "dry-run",
    limit: int = 25,
    min_heuristic: float = 0.0,
    model: str | None = None,
    exemplar_dir: Path | None = None,
    unverified_only: bool = True,
    min_embedding: float | None = None,
    max_workers: int = 8,
) -> list[dict[str, Any]]:
    """Run Stage-3 verification across the top-ranked candidates concurrently."""
    candidates = store.get_top_candidates(
        limit=limit,
        min_heuristic=min_heuristic,
        unverified_only=unverified_only if provider != "dry-run" else False,
        min_embedding=min_embedding,
        min_crop_dim=settings.confirm_min_crop_dim,
    )
    if not candidates:
        return []

    exemplars = load_exemplars(exemplar_dir)
    if provider == "dry-run":
        return [verify_dry_run(cand) for cand in candidates]

    from tesla_osint.embeddings import is_valid_image

    # Recover crops/context from GCS for candidates created by earlier stateless executions
    if settings.gcs_bucket:
        missing_items: list[tuple[str, Path]] = []
        for cand in candidates:
            cid = str(cand["candidate_id"])
            crop_p = Path(str(cand["crop_path"]))
            if not is_valid_image(crop_p):
                if crop_p.exists():
                    crop_p.unlink(missing_ok=True)
                missing_items.append((f"crops/{cid}.jpg", crop_p))
            ctx_str = cand.get("context_path")
            if ctx_str:
                ctx_p = Path(str(ctx_str))
                if not is_valid_image(ctx_p):
                    if ctx_p.exists():
                        ctx_p.unlink(missing_ok=True)
                    missing_items.append((f"context/{cid}.jpg", ctx_p))
        if missing_items:
            download_batch_if_configured(
                settings.gcs_bucket,
                missing_items,
                max_workers=settings.gcs_upload_workers,
            )

    results: list[dict[str, Any]] = []
    ready_candidates: list[dict[str, Any]] = []
    for cand in candidates:
        cid = str(cand["candidate_id"])
        crop_p = Path(str(cand["crop_path"]))
        if not is_valid_image(crop_p):
            crop_p.unlink(missing_ok=True)
            payload = {"error": "crop_corrupt_or_missing"}
            store.update_candidate_vlm(
                candidate_id=cid,
                verdict="missing_asset",
                confidence=0.0,
                payload=payload,
            )
            results.append({"candidate_id": cid, "verdict": "missing_asset", "confidence": 0.0})
        else:
            ctx_str = cand.get("context_path")
            if ctx_str:
                ctx_p = Path(str(ctx_str))
                if ctx_p.exists() and not is_valid_image(ctx_p):
                    ctx_p.unlink(missing_ok=True)
            ready_candidates.append(cand)

    if not ready_candidates:
        return results

    shared_client: Any = None
    screen_cache_name: str | None = None
    if provider == "gemini":
        shared_client = _make_gemini_client(settings)
        if settings.use_context_cache:
            screen_cache_name = _get_or_create_gemini_cache(
                shared_client,
                model or settings.gemini_screen_model,
                SYSTEM_PROMPT,
                exemplars,
                ttl_sec=settings.context_cache_ttl_sec,
            )
    elif provider == "anthropic":
        import anthropic

        shared_client = anthropic.Anthropic()
    else:
        raise ValueError(f"Unsupported provider: {provider}")

    def _call_one(
        cand: dict[str, Any],
    ) -> tuple[dict[str, Any], VerificationResult | None, str | None, dict[str, Any] | None]:
        try:
            if provider == "gemini":
                res = verify_with_gemini(
                    cand,
                    settings,
                    model=model,
                    exemplars=exemplars,
                    client=shared_client,
                    cached_content=screen_cache_name,
                )
            else:
                res = verify_with_anthropic(
                    cand, settings, model=model, exemplars=exemplars, client=shared_client
                )
            verdict, payload = apply_confirmation_gate(res, cand, settings)
            final_conf = res.confidence

            # Stage-3b adversarial second-pass review for Gemini confirmed hits
            if (
                provider == "gemini"
                and settings.confirm_escalate_gemini
                and verdict == "confirmed_cybercab"
                and model is None
            ):
                screener_payload = dict(payload)
                try:
                    esc_res = verify_with_gemini(
                        cand,
                        settings,
                        model=settings.gemini_escalate_model,
                        exemplars=exemplars,
                        client=shared_client,
                        system_prompt=SYSTEM_PROMPT + "\n\n" + ESCALATE_SYSTEM_ADDENDUM,
                    )
                    esc_verdict, esc_payload = apply_confirmation_gate(esc_res, cand, settings)
                    payload = dict(esc_payload)
                    payload["screener"] = screener_payload
                    payload["escalate_model"] = settings.gemini_escalate_model
                    payload["escalate"] = esc_payload
                    payload["verdict"] = esc_verdict
                    payload["plate_boxes"] = (
                        esc_payload.get("plate_boxes")
                        if esc_payload.get("plate_boxes")
                        else screener_payload.get("plate_boxes", [])
                    )
                    payload["plate_boxes_checked"] = True
                    verdict = esc_verdict
                    final_conf = (
                        min(res.confidence, esc_res.confidence)
                        if esc_verdict == "confirmed_cybercab"
                        else esc_res.confidence
                    )
                except Exception as esc_exc:
                    payload = dict(screener_payload)
                    payload["raw_verdict"] = "confirmed_cybercab"
                    payload["verdict"] = "possible_needs_review"
                    payload["demoted_reason"] = "escalate_error"
                    payload["escalate_error"] = str(esc_exc)[:200]
                    payload["plate_boxes_checked"] = True
                    verdict = "possible_needs_review"

            return cand, res, None, {"verdict": verdict, "confidence": final_conf, "payload": payload}
        except Exception as exc:
            return cand, None, str(exc), None

    verified_uploads: list[tuple[str, bytes | Path, str]] = []
    hit_uploads: list[tuple[str, bytes | Path, str]] = []
    hits_dir = settings.data_dir / "hits"

    workers = max(1, min(max_workers, len(ready_candidates)))
    with ThreadPoolExecutor(max_workers=workers) as executor:
        futures = [executor.submit(_call_one, cand) for cand in ready_candidates]
        for fut in as_completed(futures):
            cand, res, err, final_info = fut.result()
            cand_id = str(cand["candidate_id"])
            if err is not None or res is None or final_info is None:
                results.append({"candidate_id": cand_id, "error": err or "unknown_error"})
                continue

            verdict = str(final_info["verdict"])
            confidence = float(final_info["confidence"])
            payload = dict(final_info["payload"])
            store.update_candidate_vlm(
                candidate_id=cand_id,
                verdict=verdict,
                confidence=confidence,
                payload=payload,
            )
            results.append({"candidate_id": cand_id, **payload, "confidence": confidence})

            # Upload crops/context to GCS only for VLM-screened candidates (30-day lifecycle)
            crop_p = Path(cand["crop_path"])
            ctx_str = cand.get("context_path")
            ctx_p = Path(ctx_str) if ctx_str else None
            if crop_p.exists():
                verified_uploads.append((f"crops/{cand_id}.jpg", crop_p, "image/jpeg"))
            if ctx_p is not None and ctx_p.exists():
                verified_uploads.append((f"context/{cand_id}.jpg", ctx_p, "image/jpeg"))

            if verdict in {"confirmed_cybercab", "possible_needs_review"}:
                hits_dir.mkdir(parents=True, exist_ok=True)
                ts = float(cand.get("captured_at") or datetime.now(tz=UTC).timestamp())
                dt = datetime.fromtimestamp(ts, tz=UTC)
                prefix = f"hits/{dt.year:04d}/{dt.month:02d}/{dt.day:02d}/{cand_id}"
                hit_doc = {
                    "candidate_id": cand_id,
                    "camera_id": cand["camera_id"],
                    "captured_at": ts,
                    "timestamp_utc": dt.isoformat(),
                    "yolo_conf": cand.get("yolo_conf"),
                    "heuristic_score": cand.get("heuristic_score"),
                    "vlm": payload,
                }
                hit_path = hits_dir / f"{cand_id}.json"
                hit_bytes = (json.dumps(hit_doc, indent=2) + "\n").encode("utf-8")
                hit_path.write_bytes(hit_bytes)
                hit_uploads.append((f"{prefix}.json", hit_bytes, "application/json"))
                if crop_p.exists():
                    hit_uploads.append((f"{prefix}_crop.jpg", crop_p, "image/jpeg"))
                    hit_uploads.append((f"hits/crops/{cand_id}.jpg", crop_p, "image/jpeg"))
                if ctx_p is not None and ctx_p.exists():
                    hit_uploads.append((f"{prefix}_context.jpg", ctx_p, "image/jpeg"))
                    hit_uploads.append((f"hits/context/{cand_id}.jpg", ctx_p, "image/jpeg"))

    all_uploads = verified_uploads + hit_uploads
    if all_uploads:
        upload_batch_if_configured(
            settings.gcs_bucket,
            all_uploads,
            max_workers=settings.gcs_upload_workers,
        )

    return results


PLATE_BACKFILL_PROMPT = (
    "Locate any visible front or rear license plate on the main vehicle in this crop image. "
    "Return tight [ymin, xmin, ymax, xmax] integer bounding boxes in 0..1000 normalized "
    "coordinates, or [] if no license plate is visible (e.g. side profile or obstructed)."
)


def backfill_plate_boxes(
    store: StateStore,
    settings: Settings,
    *,
    limit: int = 500,
    max_workers: int = 8,
) -> dict[str, int]:
    """Backfill tight Gemini-localized plate_boxes on existing confirmed Cybercab sightings."""
    from google.genai import types

    rows = store._conn.execute(
        """
        SELECT candidate_id, crop_path, vlm_json
        FROM candidates
        WHERE (vlm_verdict = 'confirmed_cybercab' OR human_label = 'tesla_cybercab')
          AND (
              vlm_json IS NULL
              OR COALESCE(json_extract(vlm_json, '$.plate_boxes_checked'), 0) != 1
          )
        ORDER BY created_at DESC
        LIMIT ?
        """,
        (limit,),
    ).fetchall()
    if not rows:
        return {"checked": 0, "with_plates": 0, "no_plates": 0, "errors": 0}

    candidates = [dict(r) for r in rows]
    if settings.gcs_bucket:
        missing = [
            (f"crops/{c['candidate_id']}.jpg", Path(str(c["crop_path"])))
            for c in candidates
            if not Path(str(c["crop_path"])).exists()
        ]
        if missing:
            dl_res = download_batch_if_configured(
                settings.gcs_bucket, missing, max_workers=settings.gcs_upload_workers
            )
            fallback_hits = [
                (f"hits/crops/{c['candidate_id']}.jpg", Path(str(c["crop_path"])))
                for c in candidates
                if not dl_res.get(f"crops/{c['candidate_id']}.jpg", True)
                and not Path(str(c["crop_path"])).exists()
            ]
            if fallback_hits:
                download_batch_if_configured(
                    settings.gcs_bucket, fallback_hits, max_workers=settings.gcs_upload_workers
                )

    ready = [c for c in candidates if Path(str(c["crop_path"])).exists()]
    if not ready:
        return {"checked": 0, "with_plates": 0, "no_plates": 0, "errors": len(candidates)}

    client = _make_gemini_client(settings)

    def _locate_one(cand: dict[str, Any]) -> tuple[dict[str, Any], list[list[int]] | None, str | None]:
        try:
            crop_bytes = Path(str(cand["crop_path"])).read_bytes()
            resp = client.models.generate_content(
                model=settings.gemini_screen_model,
                contents=[
                    PLATE_BACKFILL_PROMPT,
                    types.Part.from_bytes(data=crop_bytes, mime_type="image/jpeg"),
                ],
                config=types.GenerateContentConfig(
                    response_mime_type="application/json",
                    response_schema=PlateBoxesResult,
                    temperature=0.0,
                ),
            )
            parsed = PlateBoxesResult.model_validate_json((resp.text or "{}").strip())
            return cand, sanitize_plate_boxes(parsed.plate_boxes), None
        except Exception as exc:
            return cand, None, str(exc)

    checked = 0
    with_plates = 0
    no_plates = 0
    errors = len(candidates) - len(ready)

    workers = max(1, min(max_workers, len(ready)))
    with ThreadPoolExecutor(max_workers=workers) as executor:
        futures = [executor.submit(_locate_one, c) for c in ready]
        for fut in as_completed(futures):
            cand, boxes, err = fut.result()
            if err is not None or boxes is None:
                errors += 1
                continue
            raw_json = cand.get("vlm_json")
            try:
                merged = json.loads(raw_json) if raw_json else {}
                if not isinstance(merged, dict):
                    merged = {}
            except Exception:
                merged = {}
            merged["plate_boxes"] = boxes
            merged["plate_boxes_checked"] = True
            store._conn.execute(
                "UPDATE candidates SET vlm_json = ? WHERE candidate_id = ?",
                (json.dumps(merged), str(cand["candidate_id"])),
            )
            checked += 1
            if boxes:
                with_plates += 1
            else:
                no_plates += 1

    store._conn.commit()
    return {
        "checked": checked,
        "with_plates": with_plates,
        "no_plates": no_plates,
        "errors": errors,
    }

