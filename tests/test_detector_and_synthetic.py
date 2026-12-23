"""Tests for padded cropping, SoM context generation, gold heuristic, and synthetic compositing."""

from __future__ import annotations

from PIL import Image

from tesla_osint.detector import (
    compute_padded_crop_box,
    make_som_context,
    score_cybercab_heuristic,
)
from tesla_osint.synthetic import composite_cutout_onto_frame, xyxy_to_yolo


def test_compute_padded_crop_box_clamps_to_bounds() -> None:
    box = compute_padded_crop_box((10, 5, 110, 85), (120, 100), pad_ratio=0.25)
    assert box == (0, 0, 120, 100)

    inner = compute_padded_crop_box((100, 100, 200, 200), (500, 500), pad_ratio=0.25)
    assert inner == (75, 75, 225, 225)


def test_make_som_context_resizes_and_preserves_rgb() -> None:
    img = Image.new("RGB", (1920, 1080), color=(90, 95, 100))
    ctx = make_som_context(img, (400, 500, 620, 660), label="cam 9 | h=0.77", max_width=1280)
    assert ctx.size == (1280, 720)
    assert ctx.mode == "RGB"


def test_gold_heuristic_separates_champagne_from_other_colors() -> None:
    gold_car = Image.new("RGB", (120, 80), color=(196, 170, 118))  # metallic champagne/gold
    white_car = Image.new("RGB", (120, 80), color=(240, 240, 240))
    blue_car = Image.new("RGB", (120, 80), color=(35, 75, 180))
    black_car = Image.new("RGB", (120, 80), color=(20, 20, 22))
    school_bus_yellow = Image.new("RGB", (120, 80), color=(255, 215, 0))

    s_gold, d_gold = score_cybercab_heuristic(gold_car, is_daytime=True)
    s_white, _ = score_cybercab_heuristic(white_car, is_daytime=True)
    s_blue, _ = score_cybercab_heuristic(blue_car, is_daytime=True)
    s_black, _ = score_cybercab_heuristic(black_car, is_daytime=True)
    s_bus, _ = score_cybercab_heuristic(school_bus_yellow, is_daytime=True)

    assert d_gold["gold_frac"] > 0.9
    assert s_gold > 0.85
    assert s_gold > s_white + 0.5
    assert s_gold > s_blue + 0.5
    assert s_gold > s_black + 0.5
    assert s_gold > s_bus + 0.4


def test_nighttime_heuristic_scores_dark_gold_and_red_lightbar_without_oversat_penalty() -> None:
    night_cybercab = Image.new("RGB", (120, 80), color=(105, 88, 56))
    for y in range(36, 44):
        for x in range(18, 102):
            night_cybercab.putpixel((x, y), (235, 35, 25))
    dark_neutral = Image.new("RGB", (120, 80), color=(25, 25, 28))

    s_night, d_night = score_cybercab_heuristic(night_cybercab, is_daytime=False)
    s_dark, _ = score_cybercab_heuristic(dark_neutral, is_daytime=False)

    assert d_night["oversat_frac"] == 0.0
    assert d_night["red_glow_frac"] > 0.0
    assert d_night["gold_frac"] > 0.3
    assert s_night >= 0.45
    assert s_night > s_dark + 0.25


def test_synthetic_composite_and_yolo_labels() -> None:
    bg = Image.new("RGB", (640, 360), color=(110, 110, 115))
    cut = Image.new("RGBA", (100, 60), color=(200, 175, 120, 255))
    comp, box = composite_cutout_onto_frame(
        bg,
        cut,
        (200, 180, 320, 250),
        jpeg_quality=55,
        blur_radius=0.5,
    )
    assert comp.size == (640, 360)
    assert box == (200, 180, 320, 250)

    label = xyxy_to_yolo(box, comp.size, class_id=0)
    parts = label.split()
    assert parts[0] == "0"
    coords = [float(p) for p in parts[1:]]
    assert all(0.0 <= c <= 1.0 for c in coords)


def test_detector_deterministic_neg_sample_rate(tmp_path) -> None:
    from tesla_osint.config import Settings
    from tesla_osint.detector import (
        DetectionBox,
        _should_sample_negative,
        process_unprocessed_frames,
    )
    from tesla_osint.storage import StateStore

    assert _should_sample_negative("cam_1_det000", 0.0) is False
    assert _should_sample_negative("cam_1_det000", 1.0) is True
    assert _should_sample_negative("cam_1_det000", 0.35) == _should_sample_negative("cam_1_det000", 0.35)

    class FakeDetector:
        def detect(self, _img):
            return [DetectionBox(10, 10, 130, 90, 0.9, 2)]

    settings = Settings(data_dir=tmp_path)
    settings.ensure_dirs()
    frame_path = settings.raw_dir / "f1.jpg"
    Image.new("RGB", (200, 150), color=(240, 240, 240)).save(frame_path, format="JPEG")

    with StateStore(settings.db_path) as store:
        store.insert_frame(
            frame_id="f1",
            camera_id="100",
            captured_at=1700000000.0,
            last_modified=None,
            sha256="abc",
            width=200,
            height=150,
            mean_luma=240.0,
            is_daytime=True,
            local_path=str(frame_path),
        )
        summary_drop = process_unprocessed_frames(
            settings,
            store,
            detector=FakeDetector(),  # type: ignore[arg-type]
            min_heuristic_to_save=0.95,
            neg_sample_rate=0.0,
        )
        assert summary_drop["filtered_low_score"] == 1
        assert summary_drop["candidates_saved"] == 0

    with StateStore(tmp_path / "state2.db") as store2:
        store2.insert_frame(
            frame_id="f1",
            camera_id="100",
            captured_at=1700000000.0,
            last_modified=None,
            sha256="abc",
            width=200,
            height=150,
            mean_luma=240.0,
            is_daytime=True,
            local_path=str(frame_path),
        )
        summary_keep = process_unprocessed_frames(
            settings,
            store2,
            detector=FakeDetector(),  # type: ignore[arg-type]
            min_heuristic_to_save=0.95,
            neg_sample_rate=1.0,
        )
        assert summary_keep["sampled_negatives"] == 1
        assert summary_keep["candidates_saved"] == 1
