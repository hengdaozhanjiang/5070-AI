"""提示词市集词库.

分类（主体/服装/配饰/场景/风格/构图...）下面挂若干分组，每个分组是一串
关键词。数据落在 data/prompt-library.json，随时可以在界面上增删改，也可以
直接编辑那个 JSON 文件。

这个模块只管存取，不管 UI。hub.py 暴露 /api/library* 让前端读、让管理后台写。
"""

from __future__ import annotations

import json
import os
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(HERE, "data")
LIB_PATH = os.path.join(DATA_DIR, "prompt-library.json")

# 读改写都是同一个进程里的短操作，一把锁足够，省得并发写坏文件。
_LOCK = threading.Lock()

# 首次启动时写进去的种子词库。分类用 id + name，分组用 name + keywords。
# 这些只是起点，用户随时能在「管理」里加自己的。
SEED = {
    "version": 1,
    "categories": [
        {
            "id": "subject",
            "name": "主体",
            "groups": [
                {
                    "name": "人物",
                    "keywords": [
                        "男性", "女性", "中性人物", "少年", "少女", "儿童", "老人",
                        "青年", "模特风角色", "中景人物", "角色扮演者", "中老年男性",
                        "中老年女性", "主角与配角", "Cosplay", "JK制服少女",
                        "背景人物", "歌手", "模特", "女孩", "偶像", "群像", "双人",
                        "武者", "舞者", "半身像", "全身像", "运动员", "超高颜值",
                        "单人肖像", "滑板少年", "近景半身", "局部特写", "亚洲女性",
                    ],
                },
                {
                    "name": "动漫形象",
                    "keywords": [
                        "动漫角色", "反派角色", "漫画角色", "匿名主体", "童话角色",
                        "英雄角色", "游戏角色", "丽日御茶子", "龙珠孙悟空",
                        "早乙女乱马", "灶门祢豆子", "八乙女日向子", "敖丙", "白蛇",
                        "碧瑶", "费尔", "路德",
                    ],
                },
            ],
        },
        {
            "id": "clothing",
            "name": "服装",
            "groups": [
                {
                    "name": "材质、质感",
                    "keywords": [
                        "蕾丝", "棉麻", "牛仔", "皮革", "丝绸", "网纱", "羊毛",
                        "天鹅绒", "薄纱半透", "编织纹理", "缎面高光", "亮片装饰",
                        "牛仔磨白", "皮革反光", "绒面磨毛", "亚麻粗纹", "针织粗线",
                        "针织细线",
                    ],
                },
                {
                    "name": "传统服饰",
                    "keywords": [
                        "藏服", "韩服", "汉服", "和服", "旗袍", "复古旗袍",
                        "苗族服饰", "民族刺绣",
                    ],
                },
                {
                    "name": "风格",
                    "keywords": [
                        "巴洛克风格", "高定风格", "朋克风格", "Y2K", "巴洛克复古",
                        "迪斯科复古", "洛可可繁复", "未来感服装", "便装", "婚纱",
                        "盔甲", "甜酷", "嘻哈", "休闲", "盐系", "英伦", "暗黑系",
                        "哥特风", "机车风", "街头风", "辣妹风", "舞台服", "乡村风",
                    ],
                },
            ],
        },
        {
            "id": "accessory",
            "name": "配饰",
            "groups": [
                {
                    "name": "包袋",
                    "keywords": [
                        "钱包", "腰包", "迷你包", "手提包", "双肩包", "托特包",
                        "斜挎包", "腋下包", "邮差包", "月牙包",
                    ],
                },
                {
                    "name": "耳饰",
                    "keywords": [
                        "耳钉", "耳环", "耳夹", "耳扣", "几何耳饰", "流苏耳饰",
                        "长坠耳饰", "珍珠耳环",
                    ],
                },
                {
                    "name": "颈部",
                    "keywords": [
                        "蝴蝶结领结", "丝巾蝴蝶结", "颈圈", "领带", "领夹", "领结",
                        "披肩", "围巾", "项链", "粗链项链", "金属颈圈",
                    ],
                },
                {
                    "name": "科技配件",
                    "keywords": ["耳机", "腕表", "项坠设备", "智能手表"],
                },
            ],
        },
        {
            "id": "scene",
            "name": "场景",
            "groups": [
                {
                    "name": "室内",
                    "keywords": [
                        "卧室", "客厅", "书房", "浴室", "厨房", "酒店房间",
                        "工作室", "咖啡馆", "健身房", "图书馆",
                    ],
                },
                {
                    "name": "室外",
                    "keywords": [
                        "街道", "海滩", "森林", "公园", "天台", "车站", "雨中街道",
                        "夜市", "花田", "山间",
                    ],
                },
                {
                    "name": "fantasy",
                    "keywords": ["星空", "废墟", "宫殿", "庭院", "异世界", "云海"],
                },
            ],
        },
        {
            "id": "style",
            "name": "风格",
            "groups": [
                {
                    "name": "摄影风格",
                    "keywords": [
                        "超写实", "电影感", "胶片质感", "时尚大片", "人像摄影",
                        "纪实摄影", "黑白摄影", "柔焦", "高对比", "复古感",
                    ],
                },
                {
                    "name": "艺术风格",
                    "keywords": [
                        "新中式", "水墨", "工笔", "油画", "赛博朋克", "蒸汽波",
                        "浮世绘", "极简", "印象派", "超现实",
                    ],
                },
            ],
        },
        {
            "id": "composition",
            "name": "构图",
            "groups": [
                {
                    "name": "景别",
                    "keywords": [
                        "全身像", "半身像", "胸像", "近景", "中景", "特写",
                        "大特写", "远景",
                    ],
                },
                {
                    "name": "角度",
                    "keywords": [
                        "平视", "低角度", "高角度", "俯拍", "仰拍", "侧面",
                        "背面", "过肩镜头",
                    ],
                },
                {
                    "name": "布局",
                    "keywords": [
                        "居中构图", "三分法", "对称构图", "留白", "景深透视",
                        "框架构图", "引导线",
                    ],
                },
            ],
        },
        {
            "id": "light",
            "name": "光线",
            "groups": [
                {
                    "name": "光源",
                    "keywords": [
                        "自然光", "窗光", "阳光", "月光", "霓虹灯", "烛光",
                        "闪光灯", "影棚灯",
                    ],
                },
                {
                    "name": "光型",
                    "keywords": [
                        "漫反射", "侧光", "逆光", "顶光", "轮廓光", "柔光",
                        "硬光", "斑驳光影",
                    ],
                },
            ],
        },
        {
            "id": "emotion",
            "name": "人物情绪",
            "groups": [
                {
                    "name": "情绪",
                    "keywords": [
                        "温柔", "冷艳", "妩媚", "妖娆", "撩人", "魅惑", "性感",
                        "清纯", "羞涩", "自信", "慵懒", "疏离", "蔑视", "元气",
                        "忧郁", "神秘",
                    ],
                },
            ],
        },
    ],
}


def _ensure_file() -> None:
    """首次运行把种子词库写盘；已有文件就留着用户自己改过的内容。"""
    if os.path.exists(LIB_PATH):
        return
    os.makedirs(DATA_DIR, exist_ok=True)
    tmp = LIB_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(SEED, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, LIB_PATH)


def load() -> dict:
    """读整份词库。文件坏了就回退到种子，不至于让界面打不开。"""
    with _LOCK:
        _ensure_file()
        try:
            with open(LIB_PATH, "r", encoding="utf-8") as fh:
                data = json.load(fh)
        except (OSError, ValueError):
            return json.loads(json.dumps(SEED))
    if not isinstance(data, dict):
        return json.loads(json.dumps(SEED))
    data.setdefault("version", 1)
    data.setdefault("categories", [])
    return data


def save(data: dict) -> dict:
    """整份写回。先写临时文件再替换，避免写一半把词库写坏。"""
    if not isinstance(data, dict) or not isinstance(data.get("categories"), list):
        return {"ok": False, "message": "词库结构不对"}
    with _LOCK:
        os.makedirs(DATA_DIR, exist_ok=True)
        tmp = LIB_PATH + ".tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(data, fh, ensure_ascii=False, indent=2)
            os.replace(tmp, LIB_PATH)
        except OSError as exc:  # noqa: BLE001
            return {"ok": False, "message": f"写入失败：{exc}"}
    return {"ok": True, "message": "已保存"}


def _find_category(data: dict, cat_id: str):
    for c in data.get("categories") or []:
        if c.get("id") == cat_id:
            return c
    return None


def _find_group(cat: dict, group_name: str):
    for g in cat.get("groups") or []:
        if g.get("name") == group_name:
            return g
    return None


def add_keyword(cat_id: str, group_name: str, keyword: str) -> dict:
    """往某个分组的末尾加一个关键词，重复就不加。"""
    keyword = (keyword or "").strip()
    if not keyword:
        return {"ok": False, "message": "关键词是空的"}
    data = load()
    cat = _find_category(data, cat_id)
    if cat is None:
        return {"ok": False, "message": "分类不存在"}
    group = _find_group(cat, group_name)
    if group is None:
        # 分组不存在就建一个，省得用户先手动建组
        group = {"name": group_name or "自定义", "keywords": []}
        cat.setdefault("groups", []).append(group)
    kws = group.setdefault("keywords", [])
    if keyword in kws:
        return {"ok": True, "message": "已存在", "keyword": keyword}
    kws.append(keyword)
    r = save(data)
    if r.get("ok"):
        r["keyword"] = keyword
    return r


def remove_keyword(cat_id: str, group_name: str, keyword: str) -> dict:
    data = load()
    cat = _find_category(data, cat_id)
    if cat is None:
        return {"ok": False, "message": "分类不存在"}
    group = _find_group(cat, group_name)
    if group is None:
        return {"ok": False, "message": "分组不存在"}
    kws = group.get("keywords") or []
    if keyword in kws:
        kws.remove(keyword)
        return save(data)
    return {"ok": True, "message": "本来就没有"}


def add_category(cat_id: str, name: str) -> dict:
    cat_id = (cat_id or "").strip()
    name = (name or "").strip()
    if not cat_id or not name:
        return {"ok": False, "message": "分类 id 和名称都要填"}
    data = load()
    if _find_category(data, cat_id):
        return {"ok": False, "message": "分类 id 已存在"}
    data.setdefault("categories", []).append(
        {"id": cat_id, "name": name, "groups": []}
    )
    return save(data)


def add_group(cat_id: str, group_name: str) -> dict:
    group_name = (group_name or "").strip()
    if not group_name:
        return {"ok": False, "message": "分组名是空的"}
    data = load()
    cat = _find_category(data, cat_id)
    if cat is None:
        return {"ok": False, "message": "分类不存在"}
    if _find_group(cat, group_name):
        return {"ok": False, "message": "分组已存在"}
    cat.setdefault("groups", []).append({"name": group_name, "keywords": []})
    return save(data)


def random_keywords(cat_id: str | None = None, n: int = 5) -> dict:
    """从词库里随机抽关键词。给了 cat_id 就只抽那个分类。"""
    import random

    data = load()
    pool: list[str] = []
    for c in data.get("categories") or []:
        if cat_id and c.get("id") != cat_id:
            continue
        for g in c.get("groups") or []:
            pool.extend(g.get("keywords") or [])
    if not pool:
        return {"ok": False, "message": "词库是空的"}
    n = max(1, min(int(n or 5), len(pool)))
    return {"ok": True, "keywords": random.sample(pool, n)}


# --------------------------------------------------------------------------
# 我的提示词：用户自己存下来的成套提示词，单独一个文件，不和词库混。
# --------------------------------------------------------------------------

FAV_PATH = os.path.join(DATA_DIR, "my-prompts.json")


def _load_favorites() -> list:
    if not os.path.exists(FAV_PATH):
        return []
    try:
        with open(FAV_PATH, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return []
    return data if isinstance(data, list) else []


def _save_favorites(items: list) -> dict:
    with _LOCK:
        os.makedirs(DATA_DIR, exist_ok=True)
        tmp = FAV_PATH + ".tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(items, fh, ensure_ascii=False, indent=2)
            os.replace(tmp, FAV_PATH)
        except OSError as exc:  # noqa: BLE001
            return {"ok": False, "message": f"写入失败：{exc}"}
    return {"ok": True, "message": "已保存"}


def list_favorites() -> dict:
    return {"ok": True, "items": _load_favorites()}


def add_favorite(name: str, prompt: str) -> dict:
    name = (name or "").strip()
    prompt = (prompt or "").strip()
    if not prompt:
        return {"ok": False, "message": "提示词是空的"}
    if not name:
        name = prompt[:18] + ("…" if len(prompt) > 18 else "")
    items = _load_favorites()
    # 同名就覆盖，免得存一堆重名的
    items = [it for it in items if it.get("name") != name]
    items.insert(0, {"name": name, "prompt": prompt, "at": time.strftime("%Y-%m-%d %H:%M:%S")})
    r = _save_favorites(items[:200])
    if r.get("ok"):
        r["name"] = name
    return r


def remove_favorite(name: str) -> dict:
    items = [it for it in _load_favorites() if it.get("name") != name]
    return _save_favorites(items)
