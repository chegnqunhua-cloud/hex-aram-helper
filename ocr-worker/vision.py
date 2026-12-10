"""Anchor pre-filter, stitched card-region pHash, collapse-safe round tracker, and rec-only Batch=N OCR."""

from __future__ import annotations

import contextlib
import sys
import time
from dataclasses import dataclass, field
from typing import Any

import cv2
import numpy as np

from calibration import CalibrationStore, detect_aspect_ratio, project_rect
from matcher import AugmentMatcher, MatchResult, compute_icon_histogram


AUGMENT_LEVEL_BRACKETS = (3, 7, 11, 15)


def compute_anchor_stats(img_rgb: np.ndarray, anchor_rect: list[float]) -> dict[str, float]:
    """Compute 4-stat anchor metrics: mean_luma, std_luma, bright_ratio, warm_ratio."""
    h, w = img_rgb.shape[:2]
    x1, y1, x2, y2 = project_rect(anchor_rect, w, h, pad_px=0, pad_ratio=0.0)
    roi = img_rgb[y1:y2, x1:x2]
    if roi.size == 0:
        return {"mean_luma": 0.0, "std_luma": 0.0, "bright_ratio": 0.0, "warm_ratio": 0.0}

    r = roi[:, :, 0].astype(np.float32)
    g = roi[:, :, 1].astype(np.float32)
    b = roi[:, :, 2].astype(np.float32)
    luma = 0.299 * r + 0.587 * g + 0.114 * b

    bright_ratio = float(np.mean(luma >= 170.0))
    warm_ratio = float(np.mean((r - b >= 28.0) & (r >= 130.0) & (g >= 95.0)))
    return {
        "mean_luma": float(np.mean(luma)),
        "std_luma": float(np.std(luma)),
        "bright_ratio": bright_ratio,
        "warm_ratio": warm_ratio,
    }


def check_anchor(stats: dict[str, float], anchor_ref: dict[str, Any]) -> bool:
    """Validate whether ROI matches calibrated card-selection anchor (or Hextech warm-gold fallback)."""
    if not anchor_ref.get("enabled", False):
        # Heuristic fallback prior to real calibration: avoid pure-dark/flat/washed screens
        return (
            20.0 <= stats["mean_luma"] <= 235.0
            and stats["std_luma"] >= 15.0
            and (stats["bright_ratio"] >= 0.03 or stats["warm_ratio"] >= 0.03)
        )

    mean_ok = abs(stats["mean_luma"] - float(anchor_ref.get("mean_luma", 105.0))) <= float(
        anchor_ref.get("mean_tol", 55.0)
    )
    std_ok = stats["std_luma"] >= float(anchor_ref.get("std_min", 15.0))
    bright_ok = abs(stats["bright_ratio"] - float(anchor_ref.get("bright_ratio", 0.18))) <= float(
        anchor_ref.get("bright_tol", 0.25)
    )
    warm_ok = abs(stats["warm_ratio"] - float(anchor_ref.get("warm_ratio", 0.22))) <= float(
        anchor_ref.get("warm_tol", 0.25)
    )
    return bool(mean_ok and std_ok and bright_ok and warm_ok)


def _phash_from_gray(gray_img: np.ndarray) -> int:
    """Compute 63-bit AC-only DCT pHash (skips DC component so bit0 isn't constant)."""
    small = cv2.resize(gray_img, (32, 32), interpolation=cv2.INTER_AREA).astype(np.float32)
    dct = cv2.dct(small)
    ac = dct[:8, :8].flatten()[1:]
    median = float(np.median(ac))
    bits = 0
    for idx, val in enumerate(ac):
        if val > median:
            bits |= 1 << idx
    return bits


def compute_cards_phash(img_rgb: np.ndarray, title_rects: list[list[float]]) -> int:
    """Compute AC-only pHash over ONLY the stitched N title regions (zero background leakage)."""
    h, w = img_rgb.shape[:2]
    strips: list[np.ndarray] = []
    target_h = 32
    for rect in title_rects:
        x1, y1, x2, y2 = project_rect(rect, w, h, pad_px=0, pad_ratio=0.0)
        crop = img_rgb[y1:y2, x1:x2]
        if crop.size == 0:
            continue
        gray = cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY)
        resized = cv2.resize(gray, (32, target_h), interpolation=cv2.INTER_AREA)
        strips.append(resized)
    if not strips:
        return 0
    return _phash_from_gray(np.hstack(strips))


def compute_slot_phashes(img_rgb: np.ndarray, title_rects: list[list[float]]) -> list[int]:
    """Compute per-slot AC pHash so rerolled slots falling back to None still mark reroll."""
    h, w = img_rgb.shape[:2]
    hashes: list[int] = []
    for rect in title_rects:
        x1, y1, x2, y2 = project_rect(rect, w, h, pad_px=0, pad_ratio=0.0)
        crop = img_rgb[y1:y2, x1:x2]
        if crop.size == 0:
            hashes.append(0)
            continue
        hashes.append(_phash_from_gray(cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY)))
    return hashes


def hamming_distance(a: int, b: int) -> int:
    return (a ^ b).bit_count()


def _level_bracket(level: int | None) -> int:
    if level is None or level <= 0:
        return 0
    idx = 0
    for b in AUGMENT_LEVEL_BRACKETS:
        if level >= b:
            idx += 1
    return idx


@dataclass
class RoundStateTracker:
    """Collapse-safe round and per-slot reroll tracker."""

    round_num: int = 0
    slot_rerolled: list[bool] = field(default_factory=list)
    last_aug_ids: list[str | None] = field(default_factory=list)
    last_slot_phashes: list[int] = field(default_factory=list)
    last_bracket: int = 0
    overlay_visible: bool = False

    def reset(self) -> None:
        self.round_num = 0
        self.slot_rerolled = []
        self.last_aug_ids = []
        self.last_slot_phashes = []
        self.last_bracket = 0
        self.overlay_visible = False

    def on_anchor_absent(self) -> None:
        """Hide overlay on UI collapse WITHOUT advancing round or wiping per-slot reroll state."""
        self.overlay_visible = False

    def on_cards_recognized(
        self,
        aug_ids: list[str | None],
        game_level: int | None = None,
        slot_phashes: list[int] | None = None,
    ) -> tuple[int, list[bool]]:
        n = len(aug_ids)
        cur_bracket = _level_bracket(game_level)
        self.overlay_visible = True

        if self.round_num == 0:
            self.round_num = 1
            self.slot_rerolled = [False] * n
            self.last_aug_ids = list(aug_ids)
            self.last_slot_phashes = list(slot_phashes or [])
            self.last_bracket = cur_bracket
            return self.round_num, list(self.slot_rerolled)

        if len(self.last_aug_ids) != n or (cur_bracket > self.last_bracket and aug_ids != self.last_aug_ids):
            self.round_num += 1
            self.slot_rerolled = [False] * n
            self.last_aug_ids = list(aug_ids)
            self.last_slot_phashes = list(slot_phashes or [])
            self.last_bracket = max(self.last_bracket, cur_bracket)
            return self.round_num, list(self.slot_rerolled)

        changed_indices: list[int] = []
        for i in range(n):
            prev_id = self.last_aug_ids[i]
            cur_id = aug_ids[i]
            if cur_id is not None and prev_id is not None and cur_id != prev_id:
                changed_indices.append(i)
            elif (
                cur_id is None
                and prev_id is not None
                and slot_phashes is not None
                and i < len(slot_phashes)
                and i < len(self.last_slot_phashes)
                and hamming_distance(slot_phashes[i], self.last_slot_phashes[i]) > 8
            ):
                changed_indices.append(i)

        if len(changed_indices) == 1:
            idx = changed_indices[0]
            if len(self.slot_rerolled) == n:
                self.slot_rerolled[idx] = True
            self.last_aug_ids[idx] = aug_ids[idx]
            if slot_phashes is not None and len(slot_phashes) == n:
                self.last_slot_phashes = list(slot_phashes)
            return self.round_num, list(self.slot_rerolled)

        if len(changed_indices) >= 2:
            self.round_num += 1
            self.slot_rerolled = [False] * n
            self.last_aug_ids = list(aug_ids)
            self.last_slot_phashes = list(slot_phashes or [])
            self.last_bracket = max(self.last_bracket, cur_bracket)
            return self.round_num, list(self.slot_rerolled)

        for i in range(n):
            if self.last_aug_ids[i] is None and aug_ids[i] is not None:
                self.last_aug_ids[i] = aug_ids[i]
        if slot_phashes is not None and len(slot_phashes) == n:
            self.last_slot_phashes = list(slot_phashes)
        return self.round_num, list(self.slot_rerolled)


class RecEngine:
    """Lazy-loaded single Chinese PP-OCRv5 mobile rec engine (no det/cls) with Batch=N padding."""

    def __init__(self) -> None:
        self._ocr: Any = None
        self._text_rec_input_cls: Any = None

    def _ensure_loaded(self) -> None:
        if self._ocr is not None:
            return
        with contextlib.redirect_stdout(sys.stderr):
            from rapidocr import LangRec, ModelType, OCRVersion, RapidOCR
            from rapidocr.ch_ppocr_rec import TextRecInput

            ocr = RapidOCR(
                params={
                    "Global.use_det": False,
                    "Global.use_cls": False,
                    "Global.use_rec": True,
                    "Global.log_level": "error",
                    "EngineConfig.onnxruntime.intra_op_num_threads": 4,
                    "EngineConfig.onnxruntime.inter_op_num_threads": 1,
                    "Rec.ocr_version": OCRVersion.PPOCRV5,
                    "Rec.model_type": ModelType.MOBILE,
                    "Rec.lang_type": LangRec.CH,
                    "Rec.rec_batch_num": 4,
                }
            )
            warmup_img = np.full((48, 96, 3), 24, dtype=np.uint8)
            _ = ocr(warmup_img, use_det=False, use_cls=False, use_rec=True)
            self._ocr = ocr
            self._text_rec_input_cls = TextRecInput

    @staticmethod
    def _tight_trim_text_x(crop_bgr: np.ndarray) -> np.ndarray:
        """Trim excess blank horizontal margins around centered card text so short 2-char titles stay well-proportioned."""
        h, w = crop_bgr.shape[:2]
        if h <= 0 or w <= 32:
            return crop_bgr
        gray = cv2.cvtColor(crop_bgr, cv2.COLOR_BGR2GRAY)
        bg = float(np.median(gray))
        mask = np.abs(gray.astype(np.float32) - bg) > 25.0
        # Ignore outer 2px edges when computing text span so slight crop border lines don't extend trim width
        if w > 12:
            mask[:, :2] = False
            mask[:, -2:] = False
        cols = np.where(mask.any(axis=0))[0]
        if len(cols) == 0:
            return crop_bgr
        pad_x = max(8, int(round(h * 0.25)))
        x1 = max(0, int(cols[0]) - pad_x)
        x2 = min(w, int(cols[-1]) + pad_x + 1)
        if x2 - x1 < 16:
            return crop_bgr
        return crop_bgr[:, x1:x2]

    @staticmethod
    def _prepare_batch(crops_bgr: list[np.ndarray]) -> list[np.ndarray]:
        resized: list[np.ndarray] = []
        max_w = 48
        for raw_crop in crops_bgr:
            crop = RecEngine._tight_trim_text_x(raw_crop)
            ch, cw = crop.shape[:2]
            if ch <= 0 or cw <= 0:
                resized.append(np.full((48, 48, 3), 20, dtype=np.uint8))
                continue
            new_w = max(16, int(round(cw * (48.0 / float(ch)))))
            r = cv2.resize(crop, (new_w, 48), interpolation=cv2.INTER_CUBIC if ch < 48 else cv2.INTER_AREA)
            resized.append(r)
            if new_w > max_w:
                max_w = new_w

        padded: list[np.ndarray] = []
        for r in resized:
            rh, rw = r.shape[:2]
            if rw < max_w:
                # Pad using median border pixel so dark game cards don't get bright vertical edge artifacts
                border_col = np.median(r[:, -1, :], axis=0).astype(np.uint8)
                pad_block = np.tile(border_col.reshape(1, 1, 3), (rh, max_w - rw, 1))
                padded.append(np.hstack([r, pad_block]))
            else:
                padded.append(r)
        return padded

    def recognize_batch(self, crops_bgr: list[np.ndarray]) -> list[tuple[str, float]]:
        if not crops_bgr:
            return []
        self._ensure_loaded()
        batch_imgs = self._prepare_batch(crops_bgr)
        out = self._ocr.text_rec(self._text_rec_input_cls(img=batch_imgs))
        txts = list(getattr(out, "txts", None) or [])
        scores = list(getattr(out, "scores", None) or [])
        results: list[tuple[str, float]] = []
        for i in range(len(crops_bgr)):
            txt = str(txts[i]) if i < len(txts) else ""
            sc = float(scores[i]) if i < len(scores) and scores[i] is not None else 0.0
            results.append((txt, sc))
        return results


class DetLocator:
    """Lazy-loaded PP-OCRv5 mobile det-only locator used ONLY as fallback to auto-find shifted or 4-card layouts."""

    def __init__(self) -> None:
        self._det: Any = None

    def _ensure_loaded(self) -> None:
        if self._det is not None:
            return
        with contextlib.redirect_stdout(sys.stderr):
            from rapidocr import LangDet, ModelType, OCRVersion, RapidOCR

            self._det = RapidOCR(
                params={
                    "Global.use_det": True,
                    "Global.use_cls": False,
                    "Global.use_rec": False,
                    "Global.log_level": "error",
                    "EngineConfig.onnxruntime.intra_op_num_threads": 4,
                    "EngineConfig.onnxruntime.inter_op_num_threads": 1,
                    "Det.ocr_version": OCRVersion.PPOCRV5,
                    "Det.model_type": ModelType.MOBILE,
                    "Det.lang_type": LangDet.CH,
                    "Det.limit_side_len": 640,
                }
            )

    def detect_title_boxes(self, img_rgb: np.ndarray) -> list[list[float]]:
        """Detect candidate text boxes in the central card title band, returned as normalized [x, y, w, h]."""
        h, w = img_rgb.shape[:2]
        if h < 120 or w < 240:
            return []
        self._ensure_loaded()
        x1, y1 = int(round(0.06 * w)), int(round(0.30 * h))
        x2, y2 = int(round(0.94 * w)), int(round(0.50 * h))
        band_bgr = cv2.cvtColor(img_rgb[y1:y2, x1:x2], cv2.COLOR_RGB2BGR)
        bh, bw = band_bgr.shape[:2]
        scale = min(1.0, 960.0 / float(max(1, bw)))
        small = (
            cv2.resize(band_bgr, (max(32, int(round(bw * scale))), max(16, int(round(bh * scale)))), interpolation=cv2.INTER_AREA)
            if scale < 1.0
            else band_bgr
        )
        out = self._det(small)
        raw_boxes = getattr(out, "boxes", None)
        if raw_boxes is None or len(raw_boxes) == 0:
            return []

        norm_boxes: list[list[float]] = []
        for poly in raw_boxes:
            pts = np.asarray(poly, dtype=np.float32)
            if pts.ndim != 2 or pts.shape[0] < 4:
                continue
            bx1 = (float(pts[:, 0].min()) / scale + x1) / float(w)
            by1 = (float(pts[:, 1].min()) / scale + y1) / float(h)
            bx2 = (float(pts[:, 0].max()) / scale + x1) / float(w)
            by2 = (float(pts[:, 1].max()) / scale + y1) / float(h)
            nw, nh = bx2 - bx1, by2 - by1
            if 0.012 <= nw <= 0.25 and 0.010 <= nh <= 0.075:
                norm_boxes.append([max(0.0, bx1), max(0.0, by1), min(1.0 - max(0.0, bx1), nw), min(1.0 - max(0.0, by1), nh)])
        return norm_boxes


def _auto_locate_and_calibrate(
    img_rgb: np.ndarray,
    aspect: str,
    ui_scale: int,
    store: CalibrationStore,
    matcher: AugmentMatcher,
    rec_engine: RecEngine,
    det_locator: DetLocator,
) -> tuple[dict[str, Any] | None, list[SlotOutcome]]:
    """Run det-only band scan + closed-set rec matching to auto-locate 3/4 cards and silently save calibration."""
    h, w = img_rgb.shape[:2]
    cand_boxes = det_locator.detect_title_boxes(img_rgb)
    if len(cand_boxes) < 2:
        return None, []

    crops_bgr: list[np.ndarray] = []
    for rect in cand_boxes:
        px1, py1, px2, py2 = project_rect(rect, w, h, pad_px=4, pad_ratio=0.08)
        crops_bgr.append(cv2.cvtColor(img_rgb[py1:py2, px1:px2], cv2.COLOR_RGB2BGR))

    rec_results = rec_engine.recognize_batch(crops_bgr)
    matched_hits: list[tuple[list[float], str, float, MatchResult]] = []
    for rect, (txt, conf) in zip(cand_boxes, rec_results):
        m = matcher.match_title(txt, ocr_conf=conf)
        if m.augment_id is not None and m.score >= 86.0:
            matched_hits.append((rect, txt, conf, m))

    if len(matched_hits) < 2:
        return None, []

    # Group hits by tight horizontal alignment (card titles sit on the exact same Y baseline, diff < 0.005)
    best_row: list[tuple[list[float], str, float, MatchResult]] = []
    for seed in matched_hits:
        cy0 = seed[0][1] + seed[0][3] / 2.0
        row = [item for item in matched_hits if abs((item[0][1] + item[0][3] / 2.0) - cy0) <= 0.022]
        # Deduplicate overlapping boxes for the same augment ID
        unique_by_id: dict[str, tuple[list[float], str, float, MatchResult]] = {}
        for item in row:
            aid = str(item[3].augment_id)
            if aid not in unique_by_id or item[3].score > unique_by_id[aid][3].score:
                unique_by_id[aid] = item
        deduped = list(unique_by_id.values())
        if len(deduped) > 4:
            deduped.sort(key=lambda it: (it[3].score, it[2]), reverse=True)
            deduped = deduped[:4]
        if len(deduped) > len(best_row):
            best_row = deduped

    if len(best_row) < 2:
        return None, []

    best_row.sort(key=lambda item: item[0][0] + item[0][2] / 2.0)
    n_found = len(best_row)
    detected_slots = 4 if n_found == 4 else 3

    # Build clean standardized title_rects + anchor_rect from detected card centers
    centers_x = [item[0][0] + item[0][2] / 2.0 for item in best_row]
    median_cy = float(np.median([item[0][1] + item[0][3] / 2.0 for item in best_row]))
    median_h = max(0.026, min(0.042, float(np.median([item[0][3] for item in best_row])) * 1.15))

    # 4 卡画面只认出 3 张时绝不能当 3 卡档写盘：那三个中心落在 0.41/0.59 一带而不是居中 0.5，
    # 存下去会让下一轮真正的 3 卡整轮识别失败（实测偏差 0.08~0.10，1920 宽约 155–194px），
    # 而且这份坏档会写进 calibration.json、跨会话一直生效。
    # 真 3 卡行的偏移是严格对称的 [-1, 0, +1]，中心中位数必然 ≈0.5，用它当判据；
    # 判为"疑似 4 卡残缺"时与 n_found==2 同样处理：只回结果，不动校准文件。
    if n_found == 3 and abs(float(np.median(centers_x)) - 0.5) > 0.03:
        fallback_prof = store.get_or_project_profile(aspect, ui_scale, 3)
        outcomes = [
            SlotOutcome(slot_index=i, raw_text=item[1], ocr_conf=item[2], match=item[3])
            for i, item in enumerate(best_row)
        ]
        return fallback_prof, outcomes

    if n_found in (3, 4):
        pitches = [centers_x[i + 1] - centers_x[i] for i in range(n_found - 1)]
        pitch = float(np.median(pitches)) if pitches else (0.16 if detected_slots == 4 else 0.192)
        rect_w = max(0.105, min(0.155, pitch * 0.68))
        title_rects: list[list[float]] = []
        icon_rects: list[list[float]] = []
        for cx in centers_x:
            rx = max(0.0, min(1.0 - rect_w, cx - rect_w / 2.0))
            ry = max(0.0, min(1.0 - median_h, median_cy - median_h / 2.0))
            title_rects.append([round(rx, 5), round(ry, 5), round(rect_w, 5), round(median_h, 5)])
            iw = round(rect_w * 0.62, 5)
            ix = round(max(0.0, min(1.0 - iw, cx - iw / 2.0)), 5)
            iy = round(max(0.0, ry - 0.172), 5)
            icon_rects.append([ix, iy, iw, 0.14])

        anchor_idx = 1
        acx = centers_x[anchor_idx]
        ax = max(0.0, min(1.0 - rect_w, acx - rect_w / 2.0))
        ay = max(0.0, min(1.0 - 0.065, median_cy - 0.020))
        anchor_rect = [round(ax, 5), round(ay, 5), round(rect_w, 5), 0.065]
        stats = compute_anchor_stats(img_rgb, anchor_rect)

        learned_profile = {
            "aspect_ratio": aspect,
            "ui_scale": int(ui_scale),
            "slot_count": detected_slots,
            "calibrated": True,
            "builtin": False,
            "anchor_rect": anchor_rect,
            "anchor_ref": {
                "enabled": True,
                "mean_luma": round(stats["mean_luma"], 2),
                "std_luma": round(stats["std_luma"], 2),
                "bright_ratio": round(stats["bright_ratio"], 4),
                "warm_ratio": round(stats["warm_ratio"], 4),
                "mean_tol": 42.0,
                "std_min": max(16.0, round(stats["std_luma"] * 0.45, 2)),
                "bright_tol": 0.24,
                "warm_tol": 0.24,
            },
            "title_rects": title_rects,
            "icon_rects": icon_rects,
            "phash_threshold": 10,
        }
        try:
            saved = store.upsert_profile(learned_profile)
        except Exception:
            saved = learned_profile
        outcomes = [
            SlotOutcome(slot_index=i, raw_text=item[1], ocr_conf=item[2], match=item[3])
            for i, item in enumerate(best_row)
        ]
        return saved, outcomes

    # n_found == 2: return immediate hits without overwriting calibration until 3/4 slots are seen
    fallback_prof = store.get_or_project_profile(aspect, ui_scale, 3)
    outcomes = [
        SlotOutcome(slot_index=i, raw_text=item[1], ocr_conf=item[2], match=item[3])
        for i, item in enumerate(best_row)
    ]
    return fallback_prof, outcomes


@dataclass
class SlotOutcome:
    slot_index: int
    raw_text: str
    ocr_conf: float
    match: MatchResult


@dataclass
class FrameRecognitionResult:
    kind: str  # ok | stage_skip | fatal_error
    code: str | None
    slot_count: int
    aspect_ratio: str
    ui_scale: int
    elapsed_ms: float
    round_num: int
    slot_rerolled: list[bool]
    slots: list[SlotOutcome]
    matched_count: int
    message: str = ""
    det_used: bool = False
    auto_calibrated: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "code": self.code,
            "slot_count": self.slot_count,
            "aspect_ratio": self.aspect_ratio,
            "ui_scale": self.ui_scale,
            "elapsed_ms": round(self.elapsed_ms, 2),
            "round": self.round_num,
            "slot_rerolled": self.slot_rerolled,
            "matched_count": self.matched_count,
            "message": self.message,
            "det_used": self.det_used,
            "auto_calibrated": self.auto_calibrated,
            "slots": [
                {
                    "slot_index": s.slot_index,
                    "raw_text": s.raw_text,
                    "ocr_conf": round(s.ocr_conf, 4),
                    "augment_id": s.match.augment_id,
                    "matched_name": s.match.matched_name,
                    "match_mode": s.match.mode,
                    "match_score": round(s.match.score, 2),
                    "is_transmuted": s.match.is_transmuted,
                    "ambiguous_ids": s.match.ambiguous_ids,
                }
                for s in self.slots
            ],
        }


def _evaluate_profile_slots(
    img_rgb: np.ndarray,
    profile: dict[str, Any],
    matcher: AugmentMatcher,
    rec_engine: RecEngine,
) -> tuple[list[SlotOutcome], list[np.ndarray], list[list[float] | None]]:
    h, w = img_rgb.shape[:2]
    title_rects: list[list[float]] = profile["title_rects"]
    icon_rects: list[list[float]] = profile.get("icon_rects", [])
    use_icon_hist = bool(matcher.icon_refs)

    crops_bgr: list[np.ndarray] = []
    icon_hists: list[list[float] | None] = []
    for idx, rect in enumerate(title_rects):
        x1, y1, x2, y2 = project_rect(rect, w, h, pad_px=2, pad_ratio=0.02)
        crop_rgb = img_rgb[y1:y2, x1:x2]
        crops_bgr.append(cv2.cvtColor(crop_rgb, cv2.COLOR_RGB2BGR))
        if use_icon_hist and idx < len(icon_rects):
            ix1, iy1, ix2, iy2 = project_rect(icon_rects[idx], w, h, pad_px=0, pad_ratio=0.0)
            icon_hists.append(compute_icon_histogram(img_rgb[iy1:iy2, ix1:ix2]))
        else:
            icon_hists.append(None)

    rec_results = rec_engine.recognize_batch(crops_bgr)
    outcomes: list[SlotOutcome] = []
    for idx, (txt, conf) in enumerate(rec_results):
        m = matcher.match_title(txt, ocr_conf=conf, icon_hist=icon_hists[idx])
        outcomes.append(SlotOutcome(slot_index=idx, raw_text=txt, ocr_conf=conf, match=m))
    return outcomes, crops_bgr, icon_hists


def _retry_inverted_flagged_slots(
    outcomes: list[SlotOutcome],
    crops_bgr: list[np.ndarray],
    icon_hists: list[list[float] | None],
    matcher: AugmentMatcher,
    rec_engine: RecEngine,
) -> list[SlotOutcome]:
    """Run inverted-color re-test ONLY on flagged low-conf/unmatched slots without re-running forward batch."""
    retry_indices = [idx for idx, s in enumerate(outcomes) if s.ocr_conf < 0.78 or s.match.augment_id is None]
    if not retry_indices:
        return outcomes
    inv_crops = [255 - crops_bgr[idx] for idx in retry_indices]
    inv_results = rec_engine.recognize_batch(inv_crops)
    updated = list(outcomes)
    for pos, idx in enumerate(retry_indices):
        inv_txt, inv_conf = inv_results[pos]
        inv_m = matcher.match_title(inv_txt, ocr_conf=inv_conf, icon_hist=icon_hists[idx])
        orig = updated[idx]
        if (orig.match.augment_id is None and inv_m.augment_id is not None) or (
            inv_m.augment_id is not None and inv_m.score > orig.match.score
        ):
            updated[idx] = SlotOutcome(slot_index=idx, raw_text=inv_txt, ocr_conf=inv_conf, match=inv_m)
    return updated


def recognize_frame(
    img_rgb: np.ndarray,
    store: CalibrationStore,
    matcher: AugmentMatcher,
    rec_engine: RecEngine,
    tracker: RoundStateTracker,
    *,
    force: bool = False,
    ui_scale: int = 100,
    slot_count_hint: int | None = None,
    game_level: int | None = None,
    last_phash_holder: dict[str, int] | None = None,
    allow_uncalibrated: bool = True,
    det_locator: DetLocator | None = None,
    det_cooldown_holder: dict[str, float] | None = None,
) -> FrameRecognitionResult:
    """Execute full recognition loop: height-projected 3/4-card fast path + auto-det self-calibrating fallback."""
    t0 = time.perf_counter()
    h, w = img_rgb.shape[:2]
    aspect = detect_aspect_ratio(w, h)

    primary_slots = 4 if slot_count_hint == 4 else 3
    if allow_uncalibrated:
        profile_primary = store.get_or_project_profile(aspect, ui_scale, primary_slots)
        profile_alt = (
            store.get_or_project_profile(aspect, ui_scale, 4 if primary_slots == 3 else 3)
            if slot_count_hint is None
            else None
        )
    else:
        profile_primary = store.get_profile(aspect, ui_scale, primary_slots, allow_uncalibrated=False)
        profile_alt = (
            store.get_profile(aspect, ui_scale, 4 if primary_slots == 3 else 3, allow_uncalibrated=False)
            if slot_count_hint is None
            else None
        )
        if profile_primary is None and profile_alt is not None:
            profile_primary, profile_alt = profile_alt, None
        if profile_primary is None:
            return FrameRecognitionResult(
                kind="stage_skip",
                code="PROFILE_MISMATCH",
                slot_count=primary_slots,
                aspect_ratio=aspect,
                ui_scale=ui_scale,
                elapsed_ms=(time.perf_counter() - t0) * 1000.0,
                round_num=tracker.round_num,
                slot_rerolled=list(tracker.slot_rerolled),
                slots=[],
                matched_count=0,
                message=f"未找到已标定的 ({aspect}, HUD {ui_scale}%, {primary_slots}卡) Profile，请按 Ctrl+Shift+F8 校准",
            )

    # Dual-anchor pre-filter (checks both 3-card center and 4-card inner card in ~0.3 ms; zero OCR when not on cards)
    active_profile = profile_primary
    secondary_profile = profile_alt
    if not force:
        p_ok = check_anchor(compute_anchor_stats(img_rgb, profile_primary["anchor_rect"]), profile_primary.get("anchor_ref", {}))
        alt_ok = (
            check_anchor(compute_anchor_stats(img_rgb, profile_alt["anchor_rect"]), profile_alt.get("anchor_ref", {}))
            if profile_alt is not None
            else False
        )
        if not p_ok and not alt_ok:
            tracker.on_anchor_absent()
            if last_phash_holder is not None:
                last_phash_holder.pop("phash", None)
            return FrameRecognitionResult(
                kind="stage_skip",
                code="ANCHOR_NOT_CARD_SCREEN",
                slot_count=int(active_profile["slot_count"]),
                aspect_ratio=aspect,
                ui_scale=ui_scale,
                elapsed_ms=(time.perf_counter() - t0) * 1000.0,
                round_num=tracker.round_num,
                slot_rerolled=list(tracker.slot_rerolled),
                slots=[],
                matched_count=0,
                message="非选卡画面（静默跳过）",
            )
        if not p_ok and alt_ok and profile_alt is not None:
            active_profile, secondary_profile = profile_alt, profile_primary

        cur_phash = compute_cards_phash(img_rgb, active_profile["title_rects"])
        prev_phash = last_phash_holder.get("phash") if last_phash_holder is not None else None
        thresh = int(active_profile.get("phash_threshold", 10))
        if prev_phash is not None and hamming_distance(cur_phash, prev_phash) <= thresh:
            return FrameRecognitionResult(
                kind="stage_skip",
                code="FRAME_DUPLICATE_SKIP",
                slot_count=int(active_profile["slot_count"]),
                aspect_ratio=aspect,
                ui_scale=ui_scale,
                elapsed_ms=(time.perf_counter() - t0) * 1000.0,
                round_num=tracker.round_num,
                slot_rerolled=list(tracker.slot_rerolled),
                slots=[],
                matched_count=0,
                message="卡片区域未变化（跳过重复推理）",
            )
        if last_phash_holder is not None:
            last_phash_holder["phash"] = cur_phash

    used_profile = active_profile
    outcomes, crops_bgr, icon_hists = _evaluate_profile_slots(img_rgb, active_profile, matcher, rec_engine)
    hits = sum(1 for s in outcomes if s.match.augment_id is not None)

    # Same-frame 3-slot <-> 4-slot fallback (handles Jhin 4-card map seamlessly)
    target_full = int(used_profile["slot_count"])
    if secondary_profile is not None and hits < target_full:
        outcomes_alt, crops_alt, icon_hists_alt = _evaluate_profile_slots(img_rgb, secondary_profile, matcher, rec_engine)
        hits_alt = sum(1 for s in outcomes_alt if s.match.augment_id is not None)
        if hits_alt > hits:
            used_profile = secondary_profile
            outcomes = outcomes_alt
            crops_bgr = crops_alt
            icon_hists = icon_hists_alt
            hits = hits_alt
            if last_phash_holder is not None:
                last_phash_holder["phash"] = compute_cards_phash(img_rgb, secondary_profile["title_rects"])

    # Only invert-retry flagged slots of the winning profile (zero duplicate forward batch)
    outcomes = _retry_inverted_flagged_slots(outcomes, crops_bgr, icon_hists, matcher, rec_engine)
    hits = sum(1 for s in outcomes if s.match.augment_id is not None)

    slot_count = int(used_profile["slot_count"])
    min_required = 3 if slot_count == 4 else 2
    det_used = False
    auto_calibrated = False

    # Layer 2: Auto-det self-calibrating fallback if fast-path template missed (e.g. 4-card Jhin / 21:9 / shifted UI)
    if hits < min_required and det_locator is not None:
        looks_like_shop_numbers = False
        if not force:
            for s in outcomes:
                raw = s.raw_text.strip()
                if not raw:
                    continue
                digit_cnt = sum(1 for ch in raw if ch.isdigit())
                cjk_cnt = sum(1 for ch in raw if "\u4e00" <= ch <= "\u9fff")
                if digit_cnt >= 2 and cjk_cnt == 0:
                    looks_like_shop_numbers = True
                    break

        now_mono = time.monotonic()
        last_det = det_cooldown_holder.get("last_det", 0.0) if det_cooldown_holder is not None else 0.0
        if force or (not looks_like_shop_numbers and now_mono - last_det >= 5.0):
            det_used = True
            if det_cooldown_holder is not None:
                det_cooldown_holder["last_det"] = now_mono
            det_prof, det_outcomes = _auto_locate_and_calibrate(
                img_rgb, aspect, ui_scale, store, matcher, rec_engine, det_locator
            )
            det_hits = sum(1 for s in det_outcomes if s.match.augment_id is not None)
            # `_auto_locate_and_calibrate` 只找到 2 张卡时会返回 slot_count=3 的 fallback profile
            # 配 2 个 outcomes。这种人影不匹配的组合绝不能采纳：否则下面按 range(slot_count)
            # 访问 outcomes[i] 会直接 IndexError，而且把 2 元素塞进 tracker 会让下一帧
            # 3 卡到来时被误判成"新的一轮"。
            det_slot_count = int(det_prof["slot_count"]) if det_prof is not None else 0
            det_len_ok = det_prof is not None and len(det_outcomes) == det_slot_count
            if det_prof is not None and det_len_ok and det_hits >= 2 and det_hits > hits:
                used_profile = det_prof
                outcomes = det_outcomes
                hits = det_hits
                slot_count = int(det_prof["slot_count"])
                min_required = 3 if slot_count == 4 else 2
                auto_calibrated = not bool(det_prof.get("builtin", True))
                if last_phash_holder is not None:
                    last_phash_holder["phash"] = compute_cards_phash(img_rgb, det_prof["title_rects"])

    aug_ids = [s.match.augment_id for s in outcomes]
    non_empty_texts = sum(1 for s in outcomes if s.raw_text.strip())

    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    if hits >= min_required:
        slot_phashes = compute_slot_phashes(img_rgb, used_profile["title_rects"])
        # Same-card sticky slot protection: transient OCR noise/clipping on an unchanged title keeps previous hit
        if (
            not force
            and tracker.round_num > 0
            and len(outcomes) == slot_count
            and len(tracker.last_aug_ids) == slot_count
            and len(tracker.last_slot_phashes) == slot_count
        ):
            for i in range(slot_count):
                prev_aid = tracker.last_aug_ids[i]
                if (
                    outcomes[i].match.augment_id is None
                    and outcomes[i].match.mode != "ambiguous"
                    and prev_aid is not None
                    and prev_aid in matcher.augments
                    and hamming_distance(slot_phashes[i], tracker.last_slot_phashes[i]) <= 8
                ):
                    outcomes[i] = SlotOutcome(
                        slot_index=outcomes[i].slot_index,
                        raw_text=outcomes[i].raw_text,
                        ocr_conf=outcomes[i].ocr_conf,
                        match=MatchResult(
                            raw_text=outcomes[i].raw_text,
                            augment_id=prev_aid,
                            matched_name=matcher.augments[prev_aid]["n"],
                            mode="sticky_prev",
                            score=95.0,
                        ),
                    )
                    aug_ids[i] = prev_aid
            hits = sum(1 for aid in aug_ids if aid is not None)

        round_num, rerolled = tracker.on_cards_recognized(aug_ids, game_level=game_level, slot_phashes=slot_phashes)
        code = None if hits == slot_count else "PARTIAL_SLOTS_HIT"
        msg = ""
        if auto_calibrated:
            msg = f"已自动定位并保存 ({aspect}, {slot_count}卡) 坐标"
        elif code is not None:
            msg = f"部分槽位命中 ({hits}/{slot_count})"
        return FrameRecognitionResult(
            kind="ok",
            code=code,
            slot_count=slot_count,
            aspect_ratio=aspect,
            ui_scale=ui_scale,
            elapsed_ms=elapsed_ms,
            round_num=round_num,
            slot_rerolled=rerolled,
            slots=outcomes,
            matched_count=hits,
            message=msg,
            det_used=det_used,
            auto_calibrated=auto_calibrated,
        )

    if non_empty_texts == 0:
        err_code = "OCR_EMPTY_TEXT"
        msg = "锚点通过但未扫出标题文字，请检查校准框或按 F8 重试"
    elif hits == 0:
        err_code = "ALIAS_UNMATCHED"
        msg = "已识别文字但四级匹配未命中，可点击纠错写入别名"
    else:
        err_code = "PARTIAL_SLOTS_HIT"
        msg = f"命中槽位不足 ({hits}/{slot_count})"

    # Never emit kind='ok' when hits < min_required so partial animation/hover frames never overwrite a valid overlay
    return FrameRecognitionResult(
        kind="stage_skip",
        code=err_code,
        slot_count=slot_count,
        aspect_ratio=aspect,
        ui_scale=ui_scale,
        elapsed_ms=elapsed_ms,
        round_num=tracker.round_num,
        slot_rerolled=list(tracker.slot_rerolled),
        slots=outcomes,
        matched_count=hits,
        message=msg,
        det_used=det_used,
        auto_calibrated=auto_calibrated,
    )
