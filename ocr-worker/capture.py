"""Win32 Per-Monitor DPI window locator + WGC primary capture with mss fallback."""

from __future__ import annotations

import ctypes
import ctypes.wintypes as wintypes
import threading
import time
from dataclasses import dataclass
from typing import Any

import mss
import numpy as np


_DPI_INIT_DONE = False


def enable_per_monitor_dpi() -> None:
    global _DPI_INIT_DONE
    if _DPI_INIT_DONE or not hasattr(ctypes, "windll"):
        return
    try:
        # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
        ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass
    _DPI_INIT_DONE = True


def is_interactive_desktop() -> bool:
    if not hasattr(ctypes, "windll"):
        return True
    try:
        hdesk = ctypes.windll.user32.OpenInputDesktop(0, False, 0x0001)
        if hdesk:
            ctypes.windll.user32.CloseDesktop(hdesk)
            return True
        return False
    except Exception:
        return True


@dataclass
class GameWindowInfo:
    hwnd: int
    title: str
    class_name: str
    left: int
    top: int
    width: int
    height: int
    dpi: int
    is_foreground: bool
    is_minimized: bool
    exclusive_fullscreen_suspected: bool
    multi_monitor_dpi_warn: bool


@dataclass
class CaptureResult:
    ok: bool
    img_rgb: np.ndarray | None
    source: str  # wgc_game | mss_game | desktop_fallback | none
    code: str | None
    message: str
    width: int = 0
    height: int = 0
    dpi_warn: bool = False
    capture_ms: float = 0.0


def locate_game_window() -> tuple[GameWindowInfo | None, str | None]:
    """Locate League of Legends client game window and physical client area."""
    if not hasattr(ctypes, "windll"):
        return None, "GAME_WINDOW_NOT_FOUND"
    enable_per_monitor_dpi()
    if not is_interactive_desktop():
        return None, "NON_INTERACTIVE_SESSION"

    user32 = ctypes.windll.user32
    found: list[GameWindowInfo] = []
    fg_hwnd = user32.GetForegroundWindow()
    primary_dpi = 96
    try:
        primary_dpi = int(user32.GetDpiForSystem())
    except Exception:
        primary_dpi = 96

    EnumWindowsProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def _callback(hwnd: int, _lparam: int) -> bool:
        if not user32.IsWindowVisible(hwnd):
            return True
        cls_buf = ctypes.create_unicode_buffer(256)
        title_buf = ctypes.create_unicode_buffer(256)
        user32.GetClassNameW(hwnd, cls_buf, 256)
        user32.GetWindowTextW(hwnd, title_buf, 256)
        cls_name = cls_buf.value
        title = title_buf.value
        if cls_name != "RiotWindowClass" and "League of Legends" not in title:
            return True
        # Ignore launcher/lobby windows (RCLIENT); target actual match window
        if "League of Legends (TM) Client" not in title and cls_name != "RiotWindowClass":
            return True

        is_min = bool(user32.IsIconic(hwnd))
        crect = wintypes.RECT()
        if not user32.GetClientRect(hwnd, ctypes.byref(crect)):
            return True
        pt = wintypes.POINT(0, 0)
        user32.ClientToScreen(hwnd, ctypes.byref(pt))
        cw = int(crect.right - crect.left)
        ch = int(crect.bottom - crect.top)
        if cw < 320 or ch < 240:
            return True

        win_dpi = primary_dpi
        try:
            win_dpi = int(user32.GetDpiForWindow(hwnd))
        except Exception:
            pass

        # GWL_STYLE = -16, WS_POPUP = 0x80000000
        style = user32.GetWindowLongW(hwnd, -16)
        ex_style = user32.GetWindowLongW(hwnd, -20)
        # Exclusive fullscreen typically uses WS_EX_TOPMOST without WS_CAPTION/borderless popup
        exclusive_suspected = bool((ex_style & 0x00000008) and not (style & 0x00C00000) and hwnd == fg_hwnd)

        found.append(
            GameWindowInfo(
                hwnd=int(hwnd),
                title=title,
                class_name=cls_name,
                left=int(pt.x),
                top=int(pt.y),
                width=cw,
                height=ch,
                dpi=win_dpi,
                is_foreground=(int(hwnd) == int(fg_hwnd)),
                is_minimized=is_min,
                exclusive_fullscreen_suspected=exclusive_suspected,
                multi_monitor_dpi_warn=(win_dpi != primary_dpi),
            )
        )
        return False

    user32.EnumWindows(EnumWindowsProc(_callback), 0)
    if not found:
        return None, "GAME_WINDOW_NOT_FOUND"
    win = found[0]
    if win.is_minimized:
        return None, "GAME_WINDOW_NOT_FOUND"
    return win, None


class _PersistentWgcSession:
    """Single reusable WGC session per game HWND; drops frames with zero copy unless explicitly pulled."""

    def __init__(self, min_update_interval_ms: int = 250) -> None:
        self._min_update_interval_ms = min_update_interval_ms
        # RLock：grab() 持锁后会调用 _start_unlocked/_stop_unlocked，同一线程需要重入
        self._lock = threading.RLock()
        self._hwnd: int | None = None
        self._control: Any | None = None
        self._want_frame = threading.Event()
        self._frame_ready = threading.Event()
        self._closed = threading.Event()
        self._latest_rgb: np.ndarray | None = None
        # 会话代号：WGC 回调是旧会话的线程，靠它判断回调是否还属于当前会话
        self._session_gen = 0

    def _stop_unlocked(self) -> None:
        ctrl = self._control
        self._control = None
        self._hwnd = None
        self._want_frame.clear()
        self._frame_ready.clear()
        self._latest_rgb = None
        self._closed.set()
        if ctrl is not None:
            try:
                if not ctrl.is_finished():
                    ctrl.stop()
            except Exception:
                pass

    def close(self) -> None:
        with self._lock:
            self._stop_unlocked()

    def _start_unlocked(self, hwnd: int) -> bool:
        try:
            from windows_capture import WindowsCapture
        except Exception:
            return False

        self._stop_unlocked()
        # 每个会话一个独立的 closed 事件：旧会话的 on_closed 只会 set 它自己那一个，
        # 不会把刚拉起的新会话误判为已关闭（原先共享 self._closed 就是这个 bug）。
        self._closed = threading.Event()
        session_closed = self._closed
        self._session_gen += 1
        gen = self._session_gen
        # Request the very first frame immediately once session opens
        self._want_frame.set()

        cap = None
        for interval in (self._min_update_interval_ms, None):
            try:
                cap = WindowsCapture(
                    cursor_capture=False,
                    draw_border=False,
                    minimum_update_interval=interval,
                    window_hwnd=hwnd,
                )
                break
            except Exception:
                cap = None
        if cap is None:
            return False

        @cap.event
        def on_frame_arrived(frame: Any, _control: Any) -> None:
            # 旧会话线程可能还在回调，先按代号丢弃
            if gen != self._session_gen or not self._want_frame.is_set():
                return
            self._want_frame.clear()
            try:
                buf = frame.frame_buffer
                if buf is None or buf.ndim != 3 or buf.shape[2] < 3:
                    return
                # Direct BGRA -> RGB slice copy without intermediate OpenCV convert_to_bgr()
                rgb = buf[:, :, 2::-1].copy()
            except Exception:
                return
            # 拷贝完再抢锁，尽量缩短持锁时间；抢不到说明会话正在切换或读取方在忙，丢这一帧即可
            if not self._lock.acquire(timeout=0.05):
                return
            try:
                if gen != self._session_gen:
                    return
                self._latest_rgb = rgb
                self._frame_ready.set()
            finally:
                self._lock.release()

        @cap.event
        def on_closed() -> None:
            # 只关自己的会话；再去唤醒可能正在等帧的 grab()
            session_closed.set()
            if gen == self._session_gen:
                self._frame_ready.set()

        try:
            self._control = cap.start_free_threaded()
            self._hwnd = hwnd
            return True
        except Exception:
            self._stop_unlocked()
            return False

    def grab(self, hwnd: int, timeout_sec: float = 0.85) -> np.ndarray | None:
        with self._lock:
            alive = (
                self._control is not None
                and self._hwnd == hwnd
                and not self._closed.is_set()
                and not self._control.is_finished()
            )
            if not alive:
                if not self._start_unlocked(hwnd):
                    return None
            else:
                self._latest_rgb = None
                self._frame_ready.clear()
                self._want_frame.set()

        arrived = self._frame_ready.wait(timeout=timeout_sec)
        with self._lock:
            self._want_frame.clear()
            if not arrived or self._closed.is_set():
                if self._closed.is_set() or (self._control is not None and self._control.is_finished()):
                    self._stop_unlocked()
                return None
            img = self._latest_rgb
            self._latest_rgb = None
            return img


_WGC_SESSION = _PersistentWgcSession(min_update_interval_ms=250)


def close_capture_session() -> None:
    """Release any active persistent WGC capture session."""
    _WGC_SESSION.close()


def _capture_wgc_hwnd(hwnd: int, timeout_sec: float = 0.85) -> np.ndarray | None:
    return _WGC_SESSION.grab(hwnd, timeout_sec=timeout_sec)


def _capture_mss_region(left: int, top: int, width: int, height: int) -> np.ndarray | None:
    try:
        with mss.MSS() as sct:
            shot = sct.grab({"left": left, "top": top, "width": width, "height": height})
            bgra = np.frombuffer(shot.bgra, dtype=np.uint8).reshape(shot.height, shot.width, 4)
            return bgra[:, :, 2::-1].copy()
    except Exception:
        return None


def _crop_wgc_to_client(wgc_rgb: np.ndarray, win: GameWindowInfo) -> np.ndarray:
    h, w = wgc_rgb.shape[:2]
    if w >= win.width and h >= win.height and (w != win.width or h != win.height):
        # WGC window capture includes title bar / shadow borders; crop bottom-centered client area
        dx = max(0, (w - win.width) // 2)
        dy = max(0, h - win.height - dx)
        return wgc_rgb[dy : dy + win.height, dx : dx + win.width].copy()
    return wgc_rgb


def capture_game_frame(win: GameWindowInfo | None = None) -> CaptureResult:
    """Capture active LOL client area via persistent gated WGC primary with mss fallback."""
    t0 = time.perf_counter()
    err_code: str | None = None
    if win is None:
        win, err_code = locate_game_window()
    if err_code is not None or win is None:
        close_capture_session()
        return CaptureResult(
            ok=False,
            img_rgb=None,
            source="none",
            code=err_code or "GAME_WINDOW_NOT_FOUND",
            message="未检测到运行中的对局窗口" if err_code == "GAME_WINDOW_NOT_FOUND" else "非交互式桌面会话",
            capture_ms=round((time.perf_counter() - t0) * 1000.0, 2),
        )

    wgc_rgb = _capture_wgc_hwnd(win.hwnd)
    if wgc_rgb is not None and wgc_rgb.size > 0:
        client_rgb = _crop_wgc_to_client(wgc_rgb, win)
        ch, cw = client_rgb.shape[:2]
        return CaptureResult(
            ok=True,
            img_rgb=client_rgb,
            source="wgc_game",
            code="MULTI_MONITOR_DPI_WARN" if win.multi_monitor_dpi_warn else None,
            message="",
            width=cw,
            height=ch,
            dpi_warn=win.multi_monitor_dpi_warn,
            capture_ms=round((time.perf_counter() - t0) * 1000.0, 2),
        )

    mss_rgb = _capture_mss_region(win.left, win.top, win.width, win.height)
    if mss_rgb is not None and mss_rgb.size > 0:
        ch, cw = mss_rgb.shape[:2]
        return CaptureResult(
            ok=True,
            img_rgb=mss_rgb,
            source="mss_game",
            code="CAPTURE_DRIVER_FALLBACK",
            message="WGC 不可用，已回退 mss 抓图",
            width=cw,
            height=ch,
            dpi_warn=win.multi_monitor_dpi_warn,
            capture_ms=round((time.perf_counter() - t0) * 1000.0, 2),
        )

    return CaptureResult(
        ok=False,
        img_rgb=None,
        source="none",
        code="CAPTURE_DRIVER_FALLBACK",
        message="WGC 与 mss 抓图均失败，请确认游戏切为无边框模式",
        capture_ms=round((time.perf_counter() - t0) * 1000.0, 2),
    )


def capture_freeze_frame(allow_desktop_fallback: bool = True) -> CaptureResult:
    """Capture frozen frame for static Ctrl+Shift+F8 calibration (falls back to primary monitor if game closed)."""
    res = capture_game_frame()
    if res.ok and res.img_rgb is not None:
        return res
    if not allow_desktop_fallback or res.code == "NON_INTERACTIVE_SESSION":
        return res

    try:
        with mss.MSS() as sct:
            mon = sct.monitors[1] if len(sct.monitors) > 1 else sct.monitors[0]
            shot = sct.grab(mon)
            bgra = np.frombuffer(shot.bgra, dtype=np.uint8).reshape(shot.height, shot.width, 4)
            rgb = bgra[:, :, 2::-1].copy()
            return CaptureResult(
                ok=True,
                img_rgb=rgb,
                source="desktop_fallback",
                code=res.code,
                message="未检测到游戏窗口，已抓取主屏幕用于离线标定预览",
                width=rgb.shape[1],
                height=rgb.shape[0],
            )
    except Exception as exc:
        return CaptureResult(
            ok=False,
            img_rgb=None,
            source="none",
            code="CAPTURE_DRIVER_FALLBACK",
            message=f"冻结截图失败: {exc}",
        )
