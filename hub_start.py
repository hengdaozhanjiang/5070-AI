"""Hub startup splash — shows a progress bar while the hub comes up,
then hands off to the chat window and exits.

Run with pythonw.exe (no console). Polls http://127.0.0.1:PORT/api/state
and advances the bar on each successful / partially-successful response.
Closes itself once the state endpoint answers cleanly for two consecutive
ticks; fails out after 30 s with an error message instead of opening
the browser on a blank page.

Usage:
    pythonw hub_start.py [--port 8090] [--open draw]
"""

from __future__ import annotations

import argparse
import json
import os
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import tkinter as tk
from tkinter import ttk

HERE = os.path.dirname(os.path.abspath(__file__))
os.chdir(HERE)
sys.path.insert(0, HERE)

HOST = "127.0.0.1"
DEFAULT_PORT = 8090
MAX_WAIT = 30.0         # seconds before we give up
POLL_INTERVAL = 0.25    # how often we re-check

STAGES = [
    (0,   "正在启动 hub 进程…"),
    (10,  "正在预热本地服务…"),          # _start_translator / _start_stt
    (25,  "正在等待 hub HTTP 就绪…"),    # serve_forever /api/state returns
    (55,  "正在探测服务状态…"),          # model probes / comfy_probe / tts_probe
    (85,  "正在确认所有组件正常…"),      # second clean state response
    (100, "启动完成，正在打开软件…"),
]


def _hub_already_running(port: int) -> bool:
    """True if another hub is already answering /api/state.

    Two-stage probe:
      1. TCP connect to the port — ~1ms, tells us the server is listening.
      2. One HTTP GET with a generous timeout — /api/state construction takes
         ~3.5 s the first time (model probes + comfy_probe), so we give it 8 s.
    """
    # Stage 1: fast port check
    try:
        s = socket.socket()
        s.settimeout(1.0)
        s.connect((HOST, port))
        s.close()
    except OSError:
        return False

    # Stage 2: the /api/state round-trip
    try:
        with urllib.request.urlopen(
                f"http://{HOST}:{port}/api/state", timeout=8.0) as r:
            return r.status == 200
    except Exception:
        return False


def _start_hub_background(port: int) -> subprocess.Popen | None:
    """Launch hub.py detached — only if one is not already listening."""
    if _hub_already_running(port):
        return None
    py = sys.executable
    # pythonw.exe has no console — use python.exe so we can capture logs if needed
    if py.lower().endswith("pythonw.exe"):
        alt = py.replace("pythonw.exe", "python.exe")
        if os.path.exists(alt):
            py = alt
    args = [py, os.path.join(HERE, "hub.py"),
            "--no-browser", "--keep-after-close", "--port", str(port)]
    try:
        proc = subprocess.Popen(
            args,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=0x00000008 if os.name == "nt" else 0,  # CREATE_NO_WINDOW
            cwd=HERE,
        )
        return proc
    except Exception as exc:
        print(f"failed to start hub: {exc}", file=sys.stderr)
        return None


def _fetch_state(port: int, timeout: float = 3.0) -> dict | None:
    """GET /api/state, return parsed JSON or None on failure."""
    try:
        with urllib.request.urlopen(
                f"http://{HOST}:{port}/api/state", timeout=timeout) as r:
            if r.status != 200:
                return None
            return json.loads(r.read())
    except Exception:
        return None


def _kill_old_chat_window() -> None:
    """Kill any lingering Edge window that is pointing at our app.

    If the user closed the hub but kept the chat browser open, that window
    is stale: its JS already concluded "hub 断开" and even if the hub comes
    back the old setInterval context can be in a weird state. Worse, hub.py's
    open_window() calls focus_app_window() first — it finds the stale window
    by title and just focuses it, never loading the new HTML. That is exactly
    the "still have to F5" bug.

    wmic was removed from Windows 11, so filter by command line via
    PowerShell's CIM (Get-CimInstance), which is always present.
    """
    if os.name != "nt":
        return
    try:
        ps = (
            "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | "
            "Where-Object { $_.CommandLine -like '*127.0.0.1:8090*' } | "
            "ForEach-Object { $_.ProcessId }"
        )
        result = subprocess.run(
            ["powershell", "-NoProfile", "-Command", ps],
            capture_output=True, text=True, timeout=15,
        )
        pids = [line.strip() for line in result.stdout.splitlines() if line.strip().isdigit()]
        if pids:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID"] + pids,
                capture_output=True, timeout=10,
            )
    except Exception:
        # Fall back to killing every msedge — the app profile is dedicated, so
        # there is nothing else of value running in it.
        try:
            subprocess.run(
                ["taskkill", "/F", "/IM", "msedge.exe", "/T"],
                capture_output=True, timeout=10,
            )
        except Exception:
            pass


def _send_f5(port: int) -> None:
    """Wait for the app window to appear, then press F5 once.

    The window is opened right after the hub answers cleanly, but the very
    first page load can still race the hub's first few probes. One F5, a few
    seconds in, lands the page against a fully-ready hub — exactly what the
    user does by hand today. Runs on a background thread so it never blocks
    the splash from closing.
    """
    if os.name != "nt":
        return
    time.sleep(3.5)  # let Edge finish loading the first page
    try:
        import hub as hubmod
        hwnd = hubmod._find_app_window(timeout=6.0)
        if not hwnd:
            return
        import ctypes
        user32 = ctypes.windll.user32
        user32.SetForegroundWindow(hwnd)
        time.sleep(0.3)
        VK_F5 = 0x74
        KEYEVENTF_KEYUP = 0x0002
        user32.keybd_event(VK_F5, 0, 0, 0)
        user32.keybd_event(VK_F5, 0, KEYEVENTF_KEYUP, 0)
    except Exception:
        pass


def _open_browser(port: int, panel: str) -> None:
    """Open the chat window once, then auto-refresh it a few seconds later.

    The refresh is the whole fix: the first load can race the hub, and the
    one F5 lands it on a ready hub. No process-killing, no preflight tricks.
    """
    suffix = f"#{panel}" if panel else ""
    url = f"http://{HOST}:{port}/{suffix}"

    _kill_old_chat_window()
    time.sleep(1.0)  # let Edge fully exit before respawning

    try:
        import hub as hubmod
        profile_dir = os.path.join(HERE, "data", "edge-profile")
        hubmod.open_window(url, profile_dir, block=False)
    except Exception:
        import webbrowser
        webbrowser.open(url)

    # Refresh on a background thread; the splash closes immediately.
    threading.Thread(target=_send_f5, args=(port,), daemon=True).start()


def _pick_stage(value: int) -> tuple[int, str]:
    """Return (bar_value, label) for the highest stage whose threshold <= value."""
    bar, label = 0, STAGES[0][1]
    for threshold, text in STAGES:
        if value >= threshold:
            bar, label = threshold, text
        else:
            break
    return bar, label


class Splash:
    def __init__(self, port: int, already_running: bool = False, open_panel: str = ""):
        self.port = port
        self.root = tk.Tk()
        self.root.title("橙芯绘话 · 启动中")
        self.root.geometry("440x240")
        self.root.resizable(False, False)
        self.root.attributes("-topmost", True)

        # Centre on screen
        self.root.update_idletasks()
        w, h = 440, 240
        sw = self.root.winfo_screenwidth()
        sh = self.root.winfo_screenheight()
        self.root.geometry(f"{w}x{h}+{(sw - w) // 2}+{(sh - h) // 2}")

        self.root.configure(bg="#1e1e24")
        self._already_running = already_running
        self._open_panel = open_panel

        # --- title row ---
        title = tk.Label(
            self.root, text="橙芯绘话",
            fg="#f5d36e", bg="#1e1e24",
            font=("Segoe UI", 16, "bold"),
        )
        title.pack(pady=(32, 4))

        subtitle = tk.Label(
            self.root, text="正在初始化本地 AI 服务…",
            fg="#888", bg="#1e1e24",
            font=("Segoe UI", 9),
        )
        subtitle.pack()

        # --- progress bar ---
        style = ttk.Style(self.root)
        try:
            style.theme_use("clam")
        except tk.TclError:
            pass
        style.configure(
            "Hub.Horizontal.TProgressbar",
            troughcolor="#2a2a33",
            background="#f5d36e",
            bordercolor="#1e1e24",
            lightcolor="#f5d36e",
            darkcolor="#f5d36e",
            thickness=18,
        )
        # Error style
        style.configure(
            "HubError.Horizontal.TProgressbar",
            troughcolor="#2a2a33",
            background="#d44",
            thickness=18,
        )

        self.bar = ttk.Progressbar(
            self.root, orient="horizontal", length=360, mode="determinate",
            style="Hub.Horizontal.TProgressbar",
        )
        self.bar.pack(pady=(24, 8))
        self.bar["value"] = 0

        self.lbl = tk.Label(
            self.root, text=STAGES[0][1],
            fg="#bbb", bg="#1e1e24",
            font=("Segoe UI", 9),
        )
        self.lbl.pack()

        self.pct = tk.Label(
            self.root, text="0 %",
            fg="#f5d36e", bg="#1e1e24",
            font=("Segoe UI", 10, "bold"),
        )
        self.pct.pack(pady=(4, 0))

        threading.Thread(target=self._worker, daemon=True).start()

    # ---------- worker ----------
    def _worker(self) -> None:
        """Poll the hub and advance the bar."""
        t0 = time.time()
        http_seen = False
        clean_ticks = 0

        if not self._already_running:
            self._set(0, "正在启动 hub 进程…")

        # Wait for port to open (fast TCP connect, not slow urlopen)
        while time.time() - t0 < MAX_WAIT:
            try:
                s = socket.socket()
                s.settimeout(0.5)
                s.connect((HOST, self.port))
                s.close()
                http_seen = True
                break
            except OSError:
                pass
            if not self._already_running:
                progress = min(10, int((time.time() - t0) / MAX_WAIT * 12))
                self._set(progress, "正在预热本地服务…")
            time.sleep(POLL_INTERVAL)

        if not http_seen:
            self._fail("hub 进程启动超时。请关闭所有橙芯绘话窗口后重试。")
            return

        # Hub is reachable — now verify it's healthy
        self._set(25, "正在等待 hub HTTP 就绪…")
        last_state: dict | None = None
        while time.time() - t0 < MAX_WAIT:
            state = _fetch_state(self.port, timeout=5.0)
            if state is None:
                self._set(30, "正在探测服务状态（等待响应）…")
                time.sleep(POLL_INTERVAL)
                continue

            models = state.get("models") or []
            comfy = state.get("comfy") or {}
            sd = state.get("sd") or {}

            # Track consecutive identical responses — two means "settled"
            state_key = json.dumps(state, sort_keys=True, default=str)
            if last_state is None:
                clean_ticks = 1
            elif last_state == state_key:
                clean_ticks += 1
            else:
                clean_ticks = 1
            last_state = state_key

            parts = []
            if sd.get("enabled") is False:
                parts.append("SD 已废弃")
            if comfy.get("enabled"):
                parts.append("Qwen 图像模块可用")
            if models:
                up_count = sum(1 for m in models if m.get("up"))
                parts.append(f"{len(models)} 对话模型检测到（{up_count} 运行中）")

            if clean_ticks >= 2:
                # Two identical clean ticks — hub is stable
                self._set(100, "启动完成，正在打开软件…")
                try:
                    _open_browser(self.port, self._open_panel)
                except Exception as exc:
                    print(f"open browser failed: {exc}", file=sys.stderr)
                # Close splash after the browser has time to open
                self.root.after(1500, self.root.destroy)
                return
            else:
                detail = " · ".join(parts) if parts else ""
                self._set(85, f"正在确认所有组件正常… {detail}")

            time.sleep(POLL_INTERVAL)

        self._fail("启动超时。hub 已运行但未在限定时间内返回完整状态。")

    # ---------- helpers ----------
    def _set(self, value: int, label: str) -> None:
        """Thread-safe update of the bar + label."""
        def _apply():
            real_val, real_label = _pick_stage(value)
            if self.bar["value"] < real_val:
                self.bar["value"] = real_val
            else:
                self.bar["value"] = min(real_val, self.bar["value"] + 1)
            self.lbl.configure(text=real_label)
            self.pct.configure(text=f"{int(self.bar['value'])} %")
        self.root.after(0, _apply)

    def _fail(self, msg: str) -> None:
        def _apply():
            self.bar.configure(style="HubError.Horizontal.TProgressbar")
            self.bar["value"] = 100
            self.lbl.configure(text="启动失败", fg="#e88")
            self.pct.configure(text="✗", fg="#e88")
            hint = tk.Label(
                self.root, text=msg,
                fg="#ccc", bg="#1e1e24",
                font=("Segoe UI", 8), wraplength=400, justify="center",
            )
            hint.pack(pady=(8, 0))
            self.root.bind("<Button-1>", lambda e: self.root.destroy())
            self.root.bind("<Escape>", lambda e: self.root.destroy())
        self.root.after(0, _apply)

    def run(self) -> None:
        self.root.mainloop()


def main() -> int:
    ap = argparse.ArgumentParser(description="橙芯绘话 启动引导")
    ap.add_argument("--port", type=int, default=DEFAULT_PORT)
    ap.add_argument("--open", default="",
                    help="启动后直接打开的面板：tts 或 draw")
    args = ap.parse_args()

    already = _hub_already_running(args.port)
    if not already:
        _start_hub_background(args.port)

    splash = Splash(port=args.port, already_running=already, open_panel=str(args.open).lower())
    splash.run()
    return 0


if __name__ == "__main__":
    sys.exit(main())
