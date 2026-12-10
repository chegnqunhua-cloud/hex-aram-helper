"""Multi-profile calibration store indexed by (aspect_ratio, ui_scale, slot_count)."""

from __future__ import annotations

import json
import math
import os
import shutil
from pathlib import Path
from typing import Any


STANDARD_ASPECTS: list[tuple[str, float]] = [
    ("16:9", 16.0 / 9.0),
    ("16:10", 16.0 / 10.0),
    ("21:9", 21.0 / 9.0),
    ("32:9", 32.0 / 9.0),
    ("4:3", 4.0 / 3.0),
]


def detect_aspect_ratio(width: int, height: int) -> str:
    """Map pixel dimensions to canonical aspect ratio string (e.g. '16:9', '21:9')."""
    if width <= 0 or height <= 0:
        return "16:9"
    ratio = width / float(height)
    best_name, best_val = min(STANDARD_ASPECTS, key=lambda kv: abs(kv[1] - ratio))
    if abs(best_val - ratio) <= 0.12:
        return best_name
    g = math.gcd(width, height)
    return f"{width // g}:{height // g}"


def profile_key(aspect_ratio: str, ui_scale: int, slot_count: int) -> str:
    return f"{aspect_ratio}|{int(ui_scale)}|{int(slot_count)}"


def project_rect(
    norm_rect: list[float],
    width: int,
    height: int,
    pad_px: int = 2,
    pad_ratio: float = 0.05,
) -> tuple[int, int, int, int]:
    """Convert normalized [x, y, w, h] into clamped integer pixel box (x1, y1, x2, y2)."""
    nx, ny, nw, nh = (float(norm_rect[0]), float(norm_rect[1]), float(norm_rect[2]), float(norm_rect[3]))
    rx = nx * width
    ry = ny * height
    rw = max(1.0, nw * width)
    rh = max(1.0, nh * height)
    px = max(float(pad_px), rw * pad_ratio)
    py = max(float(pad_px), rh * pad_ratio)

    x1 = max(0, int(math.floor(rx - px)))
    y1 = max(0, int(math.floor(ry - py)))
    x2 = min(width, int(math.ceil(rx + rw + px)))
    y2 = min(height, int(math.ceil(ry + rh + py)))
    if x2 <= x1:
        x2 = min(width, x1 + 1)
    if y2 <= y1:
        y2 = min(height, y1 + 1)
    return x1, y1, x2, y2


ASPECT_TO_RATIO: dict[str, float] = {name: val for name, val in STANDARD_ASPECTS}


def aspect_ratio_value(aspect_ratio: str) -> float:
    if aspect_ratio in ASPECT_TO_RATIO:
        return ASPECT_TO_RATIO[aspect_ratio]
    parts = aspect_ratio.split(":")
    if len(parts) == 2:
        try:
            a, b = float(parts[0]), float(parts[1])
            if a > 0 and b > 0:
                return a / b
        except ValueError:
            pass
    return 16.0 / 9.0


def _clamp01(v: float) -> float:
    return max(0.0, min(1.0, v))


def _make_seed_profile(aspect_ratio: str, ui_scale: int, slot_count: int) -> dict[str, Any]:
    """Generate height-projected 3/4-card profile calibrated from real 4K 16:9 gameplay measurements."""
    ar_val = max(1.0, aspect_ratio_value(aspect_ratio))
    # Real 4K 16:9 measurements (Screen01.png): 3-card centers at 0.3081 / 0.5000 / 0.6919, title y=0.397, h=0.028.
    # Modal UI scales primarily with viewport height H and stays horizontally centered at x=0.5.
    if slot_count == 4:
        pitch_h = 0.323
        title_w_h = 0.215
        icon_w_h = 0.130
        offsets_h = [-1.5 * pitch_h, -0.5 * pitch_h, 0.5 * pitch_h, 1.5 * pitch_h]
        anchor_cx_h = -0.5 * pitch_h
    else:
        pitch_h = 0.3412
        title_w_h = 0.2311
        icon_w_h = 0.1422
        offsets_h = [-pitch_h, 0.0, pitch_h]
        anchor_cx_h = 0.0

    title_w = min(0.24, title_w_h / ar_val)
    icon_w = min(0.16, icon_w_h / ar_val)
    title_y = 0.397
    title_h = 0.028
    icon_y = 0.225
    icon_h = 0.140

    title_rects: list[list[float]] = []
    icon_rects: list[list[float]] = []
    for off_h in offsets_h:
        cx = 0.5 + off_h / ar_val
        tx = _clamp01(cx - title_w / 2.0)
        ix = _clamp01(cx - icon_w / 2.0)
        title_rects.append([round(tx, 5), title_y, round(min(title_w, 1.0 - tx), 5), title_h])
        icon_rects.append([round(ix, 5), icon_y, round(min(icon_w, 1.0 - ix), 5), icon_h])

    anchor_cx = 0.5 + anchor_cx_h / ar_val
    anchor_x = _clamp01(anchor_cx - title_w / 2.0)
    anchor_rect = [round(anchor_x, 5), 0.390, round(min(title_w, 1.0 - anchor_x), 5), 0.065]

    return {
        "key": profile_key(aspect_ratio, ui_scale, slot_count),
        "aspect_ratio": aspect_ratio,
        "ui_scale": int(ui_scale),
        "slot_count": int(slot_count),
        "calibrated": True,
        "builtin": True,
        "anchor_rect": anchor_rect,
        "anchor_ref": {
            "enabled": True,
            "mean_luma": 30.43,
            "std_luma": 55.66,
            "bright_ratio": 0.0648,
            "warm_ratio": 0.0572,
            "mean_tol": 42.0,
            "std_min": 18.0,
            "bright_tol": 0.24,
            "warm_tol": 0.24,
        },
        "title_rects": title_rects,
        "icon_rects": icon_rects,
        "phash_threshold": 10,
    }


def build_default_store() -> dict[str, Any]:
    profiles: dict[str, Any] = {}
    for ar in ("16:9", "21:9", "16:10"):
        for sc in (100, 80):
            for slots in (3, 4):
                p = _make_seed_profile(ar, sc, slots)
                profiles[p["key"]] = p
    return {"schema_version": 1, "profiles": profiles}


class CalibrationStore:
    """Manages loading, fallback resolution, and atomic persistence of calibration.json."""

    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        self.data: dict[str, Any] = build_default_store()
        self.load()

    def load(self) -> None:
        defaults = build_default_store()
        if not self.path.exists():
            self.data = defaults
            return
        try:
            loaded = json.loads(self.path.read_text(encoding="utf-8"))
            if not isinstance(loaded, dict) or not isinstance(loaded.get("profiles"), dict):
                raise ValueError("Invalid calibration schema")
            merged_profiles = dict(defaults["profiles"])
            # Only preserve user/auto-calibrated profiles over new built-in real-game templates
            for k, v in loaded["profiles"].items():
                if isinstance(v, dict) and bool(v.get("calibrated", False)) and not bool(v.get("builtin", False)):
                    merged_profiles[k] = v
            self.data = {"schema_version": int(loaded.get("schema_version", 1)), "profiles": merged_profiles}
        except Exception:
            bak_path = self.path.with_suffix(".json.bak")
            try:
                shutil.copy2(self.path, bak_path)
            except OSError:
                pass
            self.data = defaults

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(self.data, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, self.path)

    def get_profile(
        self,
        aspect_ratio: str,
        ui_scale: int,
        slot_count: int,
        *,
        allow_uncalibrated: bool = True,
    ) -> dict[str, Any] | None:
        prof = self.data["profiles"].get(profile_key(aspect_ratio, ui_scale, slot_count))
        if prof is None:
            return None
        if not allow_uncalibrated and not bool(prof.get("calibrated", False)):
            return None
        return prof

    def get_or_project_profile(self, aspect_ratio: str, ui_scale: int, slot_count: int) -> dict[str, Any]:
        """Return saved/built-in profile or dynamically project one from viewport aspect ratio (zero manual calibration)."""
        existing = self.data["profiles"].get(profile_key(aspect_ratio, ui_scale, slot_count))
        if existing is not None:
            return existing
        return _make_seed_profile(aspect_ratio, ui_scale, slot_count)

    def has_calibrated_profile(
        self,
        aspect_ratio: str,
        ui_scale: int,
        slot_count_hint: int | None = None,
    ) -> bool:
        slots = (int(slot_count_hint),) if slot_count_hint in (3, 4) else (3, 4)
        return any(self.get_profile(aspect_ratio, ui_scale, s, allow_uncalibrated=False) is not None for s in slots)

    @staticmethod
    def _validate_rect(rect: list[float], name: str) -> list[float]:
        if len(rect) != 4:
            raise ValueError(f"{name} must have 4 floats [x, y, w, h]")
        x, y, w, h = (float(rect[0]), float(rect[1]), float(rect[2]), float(rect[3]))
        if not (0.0 <= x <= 1.0 and 0.0 <= y <= 1.0 and w > 0.0 and h > 0.0 and x + w <= 1.0001 and y + h <= 1.0001):
            raise ValueError(f"{name} out of normalized [0, 1] bounds: {rect}")
        return [x, y, w, h]

    def upsert_profile(self, profile: dict[str, Any]) -> dict[str, Any]:
        ar = str(profile["aspect_ratio"])
        sc = int(profile["ui_scale"])
        slots = int(profile["slot_count"])
        if slots not in (3, 4):
            raise ValueError(f"slot_count must be 3 or 4, got {slots}")
        if len(profile.get("title_rects", [])) != slots:
            raise ValueError(f"title_rects length must match slot_count={slots}")

        anchor_rect = self._validate_rect(profile["anchor_rect"], "anchor_rect")
        title_rects = [self._validate_rect(r, f"title_rects[{i}]") for i, r in enumerate(profile["title_rects"])]
        icon_rects = [self._validate_rect(r, f"icon_rects[{i}]") for i, r in enumerate(profile.get("icon_rects", []))]

        k = profile_key(ar, sc, slots)
        clean = {
            "key": k,
            "aspect_ratio": ar,
            "ui_scale": sc,
            "slot_count": slots,
            "calibrated": bool(profile.get("calibrated", True)),
            "builtin": bool(profile.get("builtin", False)),
            "anchor_rect": anchor_rect,
            "anchor_ref": dict(profile.get("anchor_ref") or _make_seed_profile(ar, sc, slots)["anchor_ref"]),
            "title_rects": title_rects,
            "icon_rects": icon_rects,
            "phash_threshold": int(profile.get("phash_threshold", 10)),
        }
        self.data["profiles"][k] = clean
        self.save()
        return clean

    def list_profiles(self) -> list[dict[str, Any]]:
        return list(self.data["profiles"].values())
