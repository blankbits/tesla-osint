"""Stage-3 dual-image VLM verifier supporting Google Gemini and Anthropic Claude."""

from __future__ import annotations

import base64
import json
import os
import re
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, Field

from tesla_osint.config import Settings
from tesla_osint.storage import StateStore

SYSTEM_PROMPT = """You are an expert vehicle analyst inspecting low-resolution public traffic camera crops from Austin, Texas to detect the 2026 Tesla Cybercab (purpose-built 2-seat autonomous robotaxi).

Positive visual cues for Tesla Cybercab:
- Compact 2-seat teardrop/fastback proportions (visibly shorter than a Model 3 or Model Y).
- Signature metallic gold/champagne paint paired with large solid gold/champagne aero wheel covers.
- Solid sloping rear hatch with NO rear window.
- Production units lack side mirrors (early test units occasionally had mirrors).
- Narrow full-width front light bar (may glow RGB during pickup) and full-width rear light bar with split high-mount brake light.
- NO roof LiDAR dome or sensor rack.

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


def verify_with_gemini(
    candidate: dict[str, Any],
    settings: Settings,
    *,
    model: str | None = None,
    exemplars: list[tuple[str, Path]] | None = None,
) -> VerificationResult:
    """Verify a candidate crop using Google Gemini (google-genai SDK)."""
    from google import genai
    from google.genai import types

    use_vertex = bool(os.getenv("GOOGLE_GENAI_USE_VERTEXAI")) or not os.getenv("GEMINI_API_KEY")
    if use_vertex:
        client = genai.Client(
            vertexai=True,
            project=settings.gcp_project,
            location=settings.gcp_region,
        )
    else:
        client = genai.Client()

    contents: list[Any] = []
    for label, ex_path in exemplars or []:
        contents.append(f"Exemplar ({label}):")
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
) -> VerificationResult:
    """Verify a candidate crop using Anthropic Claude with prompt caching."""
    import anthropic

    client = anthropic.Anthropic()
    system_blocks: list[dict[str, Any]] = [
        {
            "type": "text",
            "text": SYSTEM_PROMPT,
            "cache_control": {"type": "ephemeral"},
        }
    ]

    user_content: list[dict[str, Any]] = []
    for label, ex_path in exemplars or []:
        user_content.append({"type": "text", "text": f"Exemplar ({label}):"})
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
        # Cache few-shot exemplars alongside the system prompt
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
    limit: int = 10,
    min_heuristic: float = 0.0,
    model: str | None = None,
    exemplar_dir: Path | None = None,
    unverified_only: bool = True,
) -> list[dict[str, Any]]:
    """Run Stage-3 verification across the top-ranked candidates."""
    candidates = store.get_top_candidates(
        limit=limit,
        min_heuristic=min_heuristic,
        unverified_only=unverified_only if provider != "dry-run" else False,
    )
    exemplars = load_exemplars(exemplar_dir)
    results: list[dict[str, Any]] = []

    for cand in candidates:
        if provider == "dry-run":
            payload = verify_dry_run(cand)
            results.append(payload)
            continue

        if provider == "gemini":
            res = verify_with_gemini(cand, settings, model=model, exemplars=exemplars)
        elif provider == "anthropic":
            res = verify_with_anthropic(cand, settings, model=model, exemplars=exemplars)
        else:
            raise ValueError(f"Unsupported provider: {provider}")

        payload = res.model_dump()
        store.update_candidate_vlm(
            candidate_id=cand["candidate_id"],
            verdict=res.verdict,
            confidence=res.confidence,
            payload=payload,
        )
        results.append({"candidate_id": cand["candidate_id"], **payload})

    return results
