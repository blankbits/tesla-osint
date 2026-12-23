"""Stage-3 dual-image VLM verifier supporting Google Gemini and Anthropic Claude."""

from __future__ import annotations

import base64
import json
import os
import re
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, Field

from tesla_osint.config import Settings
from tesla_osint.storage import (
    StateStore,
    download_batch_if_configured,
    upload_batch_if_configured,
)

SYSTEM_PROMPT = """You are an expert vehicle analyst inspecting low-resolution public traffic camera crops from Austin, Texas to detect the 2026 Tesla Cybercab (purpose-built 2-seat autonomous robotaxi).

Positive visual cues for Tesla Cybercab:
- Compact 2-seat teardrop/fastback proportions (visibly shorter than a Model 3 or Model Y).
- Signature metallic gold/champagne paint paired with large solid gold/champagne aero wheel covers.
- Solid sloping rear hatch with NO rear window.
- Production units lack side mirrors (early test units occasionally had mirrors).
- Narrow full-width front light bar (may glow RGB during pickup) and full-width rear light bar with split high-mount brake light.
- NO roof LiDAR dome or sensor rack.

Additional nighttime Austin CCTV cues:
- Bright blooming full-width white/blue-white front light bar spanning the nose.
- Vivid glowing horizontal red rear light bar plus a distinct glowing red/amber lower rear quarter side-marker light behind the rear wheel.
- Metallic gold/champagne body panels and flat solid aero wheel covers remain recognizable under streetlamps.

Common hard negatives to EXCLUDE:
- Tesla Model Y (Juniper refresh has a light bar but is a taller 4-door SUV with rear glass and side mirrors).
- Tesla Model 3 (4-door sedan with rear glass and side mirrors).
- Tesla Cybertruck (large angular stainless-steel pickup).
- Waymo Jaguar I-PACE (white SUV with prominent spinning roof LiDAR dome).
- 2023+ Toyota Prius, Hyundai Ioniq 6, Lucid Air, Kia EV6, or sunlit silver/tan sedans.

Always fill out observed_cues and confuser_check BEFORE deciding verdict.
If the vehicle is too small, blurry, dark, or occluded to identify reliably, return verdict="unidentifiable".
Respond strictly with a JSON object matching the requested schema."""

USER_PROMPT_TEMPLATE = """Inspect the candidate vehicle shown in the images.
- Image 1: Padded crop of the candidate vehicle (camera_id={camera_id}, day={is_daytime}, yolo_conf={yolo_conf:.2f}, heuristic={heuristic_score:.2f}).
- Image 2 (if provided): Full intersection context with the candidate boxed in magenta.

Return ONLY valid JSON with keys:
- observed_cues: list of concrete visual features visible in the crop
- confuser_check: short comparison against Model Y Juniper, Model 3, Prius, and Waymo
- image_quality: one of ["clear", "blurry", "occluded", "night_glare"]
- verdict: one of ["confirmed_cybercab", "possible_needs_review", "not_cybercab", "unidentifiable"]
- confidence: float between 0.0 and 1.0"""


class VerificationResult(BaseModel):
    """Structured observe-then-decide output schema for Stage-3 VLM verification."""

    observed_cues: list[str] = Field(default_factory=list)
    confuser_check: str
    image_quality: Literal["clear", "blurry", "occluded", "night_glare"]
    verdict: Literal[
        "confirmed_cybercab", "possible_needs_review", "not_cybercab", "unidentifiable"
    ]
    confidence: float = Field(ge=0.0, le=1.0)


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


def verify_with_gemini(
    candidate: dict[str, Any],
    settings: Settings,
    *,
    model: str | None = None,
    exemplars: list[tuple[str, Path]] | None = None,
    client: Any = None,
) -> VerificationResult:
    """Verify a candidate crop using Google Gemini (google-genai SDK)."""
    from google.genai import types

    if client is None:
        client = _make_gemini_client(settings)

    contents: list[Any] = []
    for stem, ex_path in exemplars or []:
        contents.append(format_exemplar_label(stem))
        contents.append(types.Part.from_bytes(data=ex_path.read_bytes(), mime_type="image/jpeg"))

    contents.append(build_verification_prompt(candidate))
    crop_path = Path(candidate["crop_path"])
    contents.append(types.Part.from_bytes(data=crop_path.read_bytes(), mime_type="image/jpeg"))

    ctx_path_str = candidate.get("context_path")
    if ctx_path_str and Path(ctx_path_str).exists():
        contents.append(
            types.Part.from_bytes(data=Path(ctx_path_str).read_bytes(), mime_type="image/jpeg")
        )

    resp = client.models.generate_content(
        model=model or settings.gemini_screen_model,
        contents=contents,
        config=types.GenerateContentConfig(
            system_instruction=SYSTEM_PROMPT,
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
    max_workers: int = 8,
) -> list[dict[str, Any]]:
    """Run Stage-3 verification across the top-ranked candidates concurrently."""
    candidates = store.get_top_candidates(
        limit=limit,
        min_heuristic=min_heuristic,
        unverified_only=unverified_only if provider != "dry-run" else False,
    )
    if not candidates:
        return []

    exemplars = load_exemplars(exemplar_dir)
    if provider == "dry-run":
        return [verify_dry_run(cand) for cand in candidates]

    # Recover crops/context from GCS for candidates created by earlier stateless executions
    if settings.gcs_bucket:
        missing_items: list[tuple[str, Path]] = []
        for cand in candidates:
            cid = str(cand["candidate_id"])
            crop_p = Path(str(cand["crop_path"]))
            if not crop_p.exists():
                missing_items.append((f"crops/{cid}.jpg", crop_p))
            ctx_str = cand.get("context_path")
            if ctx_str and not Path(str(ctx_str)).exists():
                missing_items.append((f"context/{cid}.jpg", Path(str(ctx_str))))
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
        if not Path(str(cand["crop_path"])).exists():
            payload = {"error": "crop_missing_in_local_and_gcs"}
            store.update_candidate_vlm(
                candidate_id=cid,
                verdict="missing_asset",
                confidence=0.0,
                payload=payload,
            )
            results.append({"candidate_id": cid, "verdict": "missing_asset", "confidence": 0.0})
        else:
            ready_candidates.append(cand)

    if not ready_candidates:
        return results

    shared_client: Any = None
    if provider == "gemini":
        shared_client = _make_gemini_client(settings)
    elif provider == "anthropic":
        import anthropic

        shared_client = anthropic.Anthropic()
    else:
        raise ValueError(f"Unsupported provider: {provider}")

    def _call_one(
        cand: dict[str, Any],
    ) -> tuple[dict[str, Any], VerificationResult | None, str | None]:
        try:
            if provider == "gemini":
                res = verify_with_gemini(
                    cand, settings, model=model, exemplars=exemplars, client=shared_client
                )
            else:
                res = verify_with_anthropic(
                    cand, settings, model=model, exemplars=exemplars, client=shared_client
                )
            return cand, res, None
        except Exception as exc:
            return cand, None, str(exc)

    hit_uploads: list[tuple[str, bytes | Path, str]] = []
    hits_dir = settings.data_dir / "hits"

    workers = max(1, min(max_workers, len(ready_candidates)))
    with ThreadPoolExecutor(max_workers=workers) as executor:
        futures = [executor.submit(_call_one, cand) for cand in ready_candidates]
        for fut in as_completed(futures):
            cand, res, err = fut.result()
            cand_id = str(cand["candidate_id"])
            if err is not None or res is None:
                results.append({"candidate_id": cand_id, "error": err or "unknown_error"})
                continue

            payload = res.model_dump()
            store.update_candidate_vlm(
                candidate_id=cand_id,
                verdict=res.verdict,
                confidence=res.confidence,
                payload=payload,
            )
            results.append({"candidate_id": cand_id, **payload})

            if res.verdict in {"confirmed_cybercab", "possible_needs_review"}:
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
                crop_p = Path(cand["crop_path"])
                if crop_p.exists():
                    hit_uploads.append((f"{prefix}_crop.jpg", crop_p, "image/jpeg"))
                ctx_str = cand.get("context_path")
                if ctx_str and Path(ctx_str).exists():
                    hit_uploads.append((f"{prefix}_context.jpg", Path(ctx_str), "image/jpeg"))

    if hit_uploads:
        upload_batch_if_configured(
            settings.gcs_bucket,
            hit_uploads,
            max_workers=settings.gcs_upload_workers,
        )

    return results
