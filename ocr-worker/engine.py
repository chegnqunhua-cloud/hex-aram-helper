"""NDJSON stdin/stdout worker sidecar for Electron Main SSOT."""

from __future__ import annotations

import argparse
import base64
import io
import json
import sys
import time
import traceback
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

WORKER_DIR = Path(__file__).resolve().parent
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from calibration import CalibrationStore, detect_aspect_ratio
from capture import capture_freeze_frame, capture_game_frame, close_capture_session, locate_game_window
from matcher import AugmentMatcher
from vision import DetLocator, RecEngine, RoundStateTracker, compute_anchor_stats, recognize_frame


def _emit(obj: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _load_image_rgb(path: str) -> np.ndarray:
    with Image.open(path) as im:
        return np.asarray(im.convert("RGB"))


def _encode_png_data_url(img_rgb: np.ndarray) -> str:
    buf = io.BytesIO()
    Image.fromarray(img_rgb, mode="RGB").save(buf, format="PNG")
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    return f"data:image/png;base64,{b64}"


class WorkerRuntime:
    def __init__(self, bundle_path: str, aliases_path: str, calibration_path: str, user_aliases_path: str | None) -> None:
        self.store = CalibrationStore(calibration_path)
        self.matcher = AugmentMatcher(bundle_path, aliases_path, user_aliases_path=user_aliases_path)
        self.rec_engine = RecEngine()
        self.det_locator = DetLocator()
        self.tracker = RoundStateTracker()
        self.last_phash_holder: dict[str, int] = {}
        self.det_cooldown_holder: dict[str, float] = {}

    def handle(self, req: dict[str, Any]) -> dict[str, Any]:
        req_id = req.get("req_id")
        cmd = req.get("cmd")

        if cmd == "ping":
            return {
                "req_id": req_id,
                "kind": "ok",
                "ready": True,
                "augment_count": len(self.matcher.augments),
                "profile_count": len(self.store.list_profiles()),
                "profiles": self.store.list_profiles(),
            }

        if cmd == "warmup":
            t0 = time.perf_counter()
            self.rec_engine._ensure_loaded()
            return {
                "req_id": req_id,
                "kind": "ok",
                "warmed": True,
                "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 2),
            }

        if cmd == "reset_match":
            close_capture_session()
            self.tracker.reset()
            self.last_phash_holder.clear()
            self.det_cooldown_holder.clear()
            return {"req_id": req_id, "kind": "ok"}

        if cmd == "get_profiles":
            return {"req_id": req_id, "kind": "ok", "profiles": self.store.list_profiles()}

        if cmd == "save_profile":
            profile = dict(req["profile"])
            img_path = req.get("sample_image_path")
            img_b64 = req.get("sample_image_b64")
            img_rgb: np.ndarray | None = None
            if img_path:
                img_rgb = _load_image_rgb(str(img_path))
            elif img_b64:
                raw = str(img_b64).split(",", 1)[-1]
                img_rgb = np.asarray(Image.open(io.BytesIO(base64.b64decode(raw))).convert("RGB"))
            if img_rgb is not None:
                stats = compute_anchor_stats(img_rgb, profile["anchor_rect"])
                profile["anchor_ref"] = {
                    "enabled": True,
                    "mean_luma": round(stats["mean_luma"], 2),
                    "std_luma": round(stats["std_luma"], 2),
                    "bright_ratio": round(stats["bright_ratio"], 4),
                    "warm_ratio": round(stats["warm_ratio"], 4),
                    "mean_tol": 48.0,
                    "std_min": max(10.0, round(stats["std_luma"] * 0.45, 2)),
                    "bright_tol": 0.25,
                    "warm_tol": 0.25,
                }
            saved = self.store.upsert_profile(profile)
            self.last_phash_holder.clear()
            return {"req_id": req_id, "kind": "ok", "profile": saved, "profiles": self.store.list_profiles()}

        if cmd == "save_user_alias":
            self.matcher.save_user_alias(str(req["raw_text"]), str(req["augment_id"]))
            return {"req_id": req_id, "kind": "ok"}

        if cmd == "freeze_capture":
            cap = capture_freeze_frame(allow_desktop_fallback=bool(req.get("allow_desktop_fallback", True)))
            if not any(bool(p.get("calibrated", False)) for p in self.store.list_profiles()):
                # Do not leave a WGC session attached if user cancels calibration before saving
                close_capture_session()
            if not cap.ok or cap.img_rgb is None:
                return {
                    "req_id": req_id,
                    "kind": "stage_skip",
                    "code": cap.code or "CAPTURE_DRIVER_FALLBACK",
                    "message": cap.message,
                }
            aspect = detect_aspect_ratio(cap.width, cap.height)
            return {
                "req_id": req_id,
                "kind": "ok",
                "source": cap.source,
                "code": cap.code,
                "message": cap.message,
                "width": cap.width,
                "height": cap.height,
                "aspect_ratio": aspect,
                "capture_ms": cap.capture_ms,
                "image_data_url": _encode_png_data_url(cap.img_rgb),
                "profiles": self.store.list_profiles(),
            }

        if cmd == "recognize_image":
            img_rgb = _load_image_rgb(str(req["image_path"]))
            res = recognize_frame(
                img_rgb,
                self.store,
                self.matcher,
                self.rec_engine,
                self.tracker,
                force=bool(req.get("force", True)),
                ui_scale=int(req.get("ui_scale", 100)),
                slot_count_hint=req.get("slot_count_hint"),
                game_level=req.get("game_level"),
                last_phash_holder=self.last_phash_holder,
                allow_uncalibrated=bool(req.get("allow_uncalibrated", True)),
                det_locator=self.det_locator,
                det_cooldown_holder=self.det_cooldown_holder,
            )
            payload = res.to_dict()
            payload["req_id"] = req_id
            return payload

        if cmd == "poll_live":
            ui_scale = int(req.get("ui_scale", 100))
            slot_hint = req.get("slot_count_hint")

            win, err_code = locate_game_window()
            if err_code is not None or win is None:
                close_capture_session()
                self.tracker.on_anchor_absent()
                self.last_phash_holder.clear()
                return {
                    "req_id": req_id,
                    "kind": "stage_skip",
                    "code": err_code or "GAME_WINDOW_NOT_FOUND",
                    "message": "未检测到运行中的对局窗口" if err_code == "GAME_WINDOW_NOT_FOUND" else "非交互式桌面会话",
                    "capture_source": "none",
                    "capture_ms": 0.0,
                    "elapsed_ms": 0.0,
                    "round": self.tracker.round_num,
                    "slot_rerolled": list(self.tracker.slot_rerolled),
                }

            cap = capture_game_frame(win=win)
            if not cap.ok or cap.img_rgb is None:
                self.tracker.on_anchor_absent()
                self.last_phash_holder.clear()
                return {
                    "req_id": req_id,
                    "kind": "stage_skip",
                    "code": cap.code or "GAME_WINDOW_NOT_FOUND",
                    "message": cap.message,
                    "capture_source": cap.source,
                    "capture_ms": cap.capture_ms,
                    "elapsed_ms": 0.0,
                    "round": self.tracker.round_num,
                    "slot_rerolled": list(self.tracker.slot_rerolled),
                }
            res = recognize_frame(
                cap.img_rgb,
                self.store,
                self.matcher,
                self.rec_engine,
                self.tracker,
                force=bool(req.get("force", False)),
                ui_scale=ui_scale,
                slot_count_hint=slot_hint,
                game_level=req.get("game_level"),
                last_phash_holder=self.last_phash_holder,
                allow_uncalibrated=True,
                det_locator=self.det_locator,
                det_cooldown_holder=self.det_cooldown_holder,
            )
            payload = res.to_dict()
            payload["req_id"] = req_id
            payload["capture_source"] = cap.source
            payload["capture_ms"] = cap.capture_ms
            return payload

        if cmd == "shutdown":
            close_capture_session()
            return {"req_id": req_id, "kind": "ok", "shutdown": True}

        return {"req_id": req_id, "kind": "fatal_error", "code": "UNKNOWN_COMMAND", "message": f"Unknown cmd: {cmd}"}


def main() -> None:
    parser = argparse.ArgumentParser(description="Hex ARAM OCR Worker NDJSON sidecar")
    parser.add_argument("--bundle", required=True)
    parser.add_argument("--aliases", required=True)
    parser.add_argument("--calibration", required=True)
    parser.add_argument("--user-aliases", default=None)
    args = parser.parse_args()

    runtime = WorkerRuntime(args.bundle, args.aliases, args.calibration, args.user_aliases)
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id: Any = None
        try:
            req = json.loads(line)
            req_id = req.get("req_id")
            resp = runtime.handle(req)
            _emit(resp)
            if resp.get("shutdown"):
                break
        except Exception as exc:
            print(traceback.format_exc(), file=sys.stderr, flush=True)
            _emit(
                {
                    "req_id": req_id,
                    "kind": "fatal_error",
                    "code": "SIDECAR_TIMEOUT_OR_CRASH",
                    "message": str(exc),
                }
            )


if __name__ == "__main__":
    main()
