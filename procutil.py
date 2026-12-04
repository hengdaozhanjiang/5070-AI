"""进程终止工具.

Windows 上 `taskkill /F` 需要足够权限，目标进程由更高权限（比如管理员）
启动时会直接返回 Access is denied —— 这正是「模型停不住」的原因。
同样场景下 WMI 的 Terminate 方法往往还能成功，所以这里做成两级兜底：
先 taskkill（快、能杀整棵进程树），不行再走 WMI Terminate，最后确认进程
是否真的消失。
"""

from __future__ import annotations

import subprocess
import time

CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def _run(cmd, timeout: float = 20.0):
    return subprocess.run(
        cmd, capture_output=True, text=True, timeout=timeout,
        creationflags=CREATE_NO_WINDOW,
    )


def powershell_pids(ps_filter: str) -> list[int]:
    """跑一段 PowerShell，把 Get-CimInstance Win32_Process 选出来的 PID 拿回来。

    wmic 在 Windows 11 已移除，凡是查进程都必须走这条路。
    """
    cmd = ("Get-CimInstance Win32_Process | Where-Object { " + ps_filter +
           " } | Select-Object -ExpandProperty ProcessId")
    try:
        out = _run(["powershell", "-NoProfile", "-NonInteractive", "-Command", cmd],
                   timeout=25).stdout or ""
    except Exception:  # noqa: BLE001
        return []
    return [int(x) for x in out.split() if x.isdigit()]


def alive(pid: int) -> bool:
    """进程还在不在。tasklist 比 PowerShell 快一个数量级，用来轮询。"""
    if not pid:
        return False
    try:
        out = _run(["tasklist", "/FI", f"PID eq {pid}", "/NH"], timeout=10).stdout or ""
    except Exception:  # noqa: BLE001
        return False
    # 查不到时 tasklist 输出 "INFO: No tasks are running..."
    return str(pid) in out and "No tasks" not in out


def _wmi_terminate(pid: int) -> None:
    ps = (
        f"$p = Get-CimInstance Win32_Process -Filter 'ProcessId={pid}'; "
        f"if ($p) {{ Invoke-CimMethod -InputObject $p -MethodName Terminate | Out-Null }}"
    )
    try:
        _run(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps], timeout=25)
    except Exception:  # noqa: BLE001
        pass


def kill_pid(pid: int, tree: bool = True, wait: float = 6.0) -> bool:
    """结束一个进程，返回它是否真的没了。

    1) taskkill /F [/T] —— 正常情况这一级就够
    2) WMI Terminate —— 权限更高的进程走这一级
    3) 轮询确认，避免「以为杀了其实还在」
    """
    if not pid:
        return True
    if not alive(pid):
        return True

    args = ["taskkill", "/F"] + (["/T"] if tree else []) + ["/PID", str(pid)]
    try:
        _run(args, timeout=20)
    except Exception:  # noqa: BLE001
        pass
    if not alive(pid):
        return True

    _wmi_terminate(pid)

    deadline = time.time() + max(0.0, wait)
    while time.time() < deadline:
        if not alive(pid):
            return True
        time.sleep(0.3)
    return not alive(pid)


def kill_pids(pids, tree: bool = True):
    """批量结束，返回 (kill 成功的, 仍然活着的)。"""
    gone, stuck = [], []
    for pid in pids:
        (gone if kill_pid(pid, tree=tree) else stuck).append(pid)
    return gone, stuck
