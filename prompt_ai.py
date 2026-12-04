"""用本地对话模型把关键词扩写成完整提示词.

不联网，走 llama.cpp 的 OpenAI 兼容接口。哪个模型在跑就用哪个，都没跑就
直接告诉用户先去启动一个。
"""

from __future__ import annotations

import json
import urllib.request

HOST = "127.0.0.1"

SYSTEM = (
    "你是 AI 绘图提示词工程师。把用户给出的关键词扩写成一段完整、具体、"
    "可直接用于出图的中文提示词。要求：\n"
    "1. 只输出提示词正文，不要解释、不要加引号、不要分点、不要写「提示词：」。\n"
    "2. 覆盖主体外貌、服装质感、姿态动作、场景环境、光线、镜头与构图、"
    "皮肤与材质细节、整体氛围。\n"
    "3. 用一个自然段写完，180 到 300 字，语言具体可感，避免空泛形容词堆砌。\n"
    "4. 不要出现「高质量」「大师作品」这类无信息量的水词。"
)


def _port_up(port: int, timeout: float = 2.0) -> bool:
    try:
        req = urllib.request.Request(f"http://{HOST}:{port}/v1/models")
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status == 200
    except Exception:  # noqa: BLE001
        return False


def pick_model(candidates) -> dict | None:
    """candidates: [{id,label,port}]，返回第一个真的在跑的。"""
    for c in candidates or []:
        port = int(c.get("port") or 0)
        if port and _port_up(port):
            return c
    return None


def expand(keywords: str, candidates, style: str = "", timeout: int = 180) -> dict:
    text = (keywords or "").strip()
    if not text:
        return {"ok": False, "message": "提示词是空的，先写几个关键词"}

    model = pick_model(candidates)
    if not model:
        return {"ok": False,
                "message": "没有运行中的对话模型，先在左侧启动 9B 或 35B"}

    user = text
    if style and style.strip():
        user = f"关键词：{text}\n整体风格倾向：{style.strip()}"
    else:
        user = f"关键词：{text}"

    payload = {
        "model": model.get("id") or "local",
        "messages": [
            {"role": "system", "content": SYSTEM},
            {"role": "user", "content": user},
        ],
        "temperature": 0.7,
        "top_p": 0.9,
        "max_tokens": 900,
        "stream": False,
    }
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        f"http://{HOST}:{model['port']}/v1/chat/completions",
        data=body,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = json.loads(r.read().decode("utf-8", "replace"))
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "message": f"模型调用失败：{exc}"}

    try:
        out = data["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError):
        return {"ok": False, "message": "模型返回格式不对"}

    out = (out or "").strip()
    # 模型偶尔还是会把前缀带上，清掉
    for prefix in ("提示词：", "提示词:", "Prompt:", "prompt:"):
        if out.startswith(prefix):
            out = out[len(prefix):].strip()
    out = out.strip('"“”')
    if not out:
        return {"ok": False, "message": "模型没有返回内容"}

    return {"ok": True, "prompt": out, "model": model.get("label") or model.get("id")}
