"""联网搜索提示词标签.

用 Danbooru 的公开标签 API（免费、无需 key）搜图片标签。搜到的标签可以
一键加进词库。Qwen-Image 是中英双语模型，英文标签直接能用。

这个模块只负责「搜」，不负责往词库里写——写入走 prompt_library。
"""

from __future__ import annotations

import json
import urllib.parse
import urllib.request

# Danbooru 的标签检索端点。注意它要求一个能识别来源的 User-Agent，
# 空 UA 会被 403。
DANBOORU_TAGS = "https://danbooru.donmai.us/tags.json"
USER_AGENT = "ChengXinHua/1.8 (local prompt library; +https://github.com/hengdaozhanjiang/5070-AI)"

# Danbooru 的 tag category: 0 通用, 1 画师, 3 作品, 4 角色
CATEGORY_NAMES = {0: "通用", 1: "画师", 3: "作品", 4: "角色"}

# 低于这个使用次数的标签基本是拼写错误或无人使用的拼接串，直接丢掉。
MIN_POST_COUNT = 50

# 中文 → 英文标签的常用词表。Danbooru 只有英文标签，用户直接搜中文会
# 一个都搜不到，所以先用这张表把中文换成英文再搜。长词优先匹配，
# 「超短裙」会被整体换成 miniskirt，而不会被「短裙」抢先拆开。
ZH2EN = {
    # 人物
    "女性": "woman", "女人": "woman", "男性": "man", "男人": "man",
    "女孩": "girl", "男孩": "boy", "少女": "girl", "少年": "boy",
    "老人": "old man", "模特": "model", "情侣": "couple", "双人": "duo",
    "偶像": "idol", "舞者": "dancer", "歌手": "singer",
    # 服装
    "超短裙": "miniskirt", "短裙": "skirt", "长裙": "long skirt",
    "裙子": "skirt", "连衣裙": "dress", "校服": "school uniform",
    "制服": "uniform", "旗袍": "qipao", "汉服": "hanfu", "和服": "kimono",
    "泳装": "swimsuit", "比基尼": "bikini", "内衣": "lingerie",
    "丝袜": "thighhighs", "长袜": "thighhighs", "高跟鞋": "high heels",
    "靴子": "boots", "衬衫": "shirt", "外套": "jacket", "大衣": "coat",
    "毛衣": "sweater", "牛仔裤": "jeans", "短裤": "shorts", "裤子": "pants",
    "蕾丝": "lace", "丝绸": "silk", "皮革": "leather", "牛仔": "denim",
    "薄纱": "sheer", "婚纱": "wedding dress", "军装": "military uniform",
    "女仆装": "maid outfit", "运动服": "tracksuit", "西装": "suit",
    # 配饰
    "项链": "necklace", "耳环": "earrings", "耳钉": "earrings",
    "手链": "bracelet", "戒指": "ring", "帽子": "hat", "眼镜": "glasses",
    "太阳镜": "sunglasses", "围巾": "scarf", "手套": "gloves",
    "手提包": "handbag", "背包": "backpack", "包": "bag",
    "发饰": "hair ornament", "发带": "hairband", "王冠": "crown",
    "头纱": "veil", "面具": "mask", "纹身": "tattoo",
    # 场景
    "卧室": "bedroom", "客厅": "living room", "厨房": "kitchen",
    "浴室": "bathroom", "教室": "classroom", "图书馆": "library",
    "街道": "street", "城市": "city", "森林": "forest", "海滩": "beach",
    "海边": "beach", "海": "sea", "山": "mountain", "花园": "garden",
    "公园": "park", "咖啡馆": "cafe", "酒吧": "bar", "车站": "station",
    "雨": "rain", "雨中": "rain", "夜晚": "night", "黄昏": "sunset",
    "星空": "starry sky", "室内": "indoors", "室外": "outdoors",
    "废墟": "ruins", "教堂": "church", "神社": "shrine", "宫殿": "palace",
    "庭院": "courtyard", "竹林": "bamboo forest", "泳池": "pool",
    # 风格
    "写实": "realistic", "超写实": "hyperrealistic", "动漫": "anime",
    "漫画": "manga", "油画": "oil painting", "水彩": "watercolor",
    "素描": "sketch", "赛博朋克": "cyberpunk", "蒸汽朋克": "steampunk",
    "哥特": "gothic", "复古": "retro", "极简": "minimalist",
    "印象派": "impressionism", "超现实": "surreal", "电影感": "cinematic",
    "胶片": "film grain", "黑白": "monochrome", "水墨": "ink painting",
    "浮世绘": "ukiyo-e", "新中式": "new chinese style",
    # 构图 / 镜头
    "特写": "close-up", "半身": "upper body", "全身": "full body",
    "远景": "wide shot", "中景": "cowboy shot", "俯视": "from above",
    "仰视": "from below", "侧脸": "profile", "背影": "from behind",
    "景深": "depth of field", "广角": "wide angle", "微距": "macro",
    # 光线
    "逆光": "backlighting", "侧光": "side lighting", "柔光": "soft lighting",
    "硬光": "hard lighting", "霓虹": "neon", "烛光": "candlelight",
    "月光": "moonlight", "阳光": "sunlight", "阴影": "shadows",
    "轮廓光": "rim light", "漫反射": "diffuse lighting",
    # 情绪
    "微笑": "smile", "哭泣": "crying", "愤怒": "angry", "害羞": "blush",
    "惊讶": "surprised", "严肃": "serious", "温柔": "gentle",
    "冷漠": "expressionless", "诱惑": "seductive", "自信": "confident",
    "妩媚": "seductive", "魅惑": "seductive", "撩人": "seductive",
    # 其他
    "长发": "long hair", "短发": "short hair", "双马尾": "twintails",
    "马尾": "ponytail", "卷发": "curly hair", "直发": "straight hair",
    "红唇": "red lips", "雀斑": "freckles", "汗水": "sweat",
    "湿身": "wet", "跑步": "running", "坐": "sitting", "站": "standing",
    "躺": "lying", "睡": "sleeping", "看书": "reading", "弹琴": "playing instrument",
}


def _has_cjk(text: str) -> bool:
    return any("\u4e00" <= ch <= "\u9fff" for ch in text or "")


def translate_query(query: str) -> str:
    """把中文搜索词换成英文。长词优先，避免「超短裙」被拆成「短裙」。

    换不出来（比如整句中文）就原样返回，让用户自己看到搜不到。
    """
    q = (query or "").strip()
    if not q or not _has_cjk(q):
        return q
    keys = sorted(ZH2EN, key=len, reverse=True)
    out = q
    for zh in keys:
        if zh in out:
            out = out.replace(zh, " " + ZH2EN[zh] + " ")
    out = " ".join(out.split())
    return out or q


def _http_json(url: str, timeout: int = 20):
    req = urllib.request.Request(
        url,
        headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read())


def search_tags(query: str, limit: int = 40,
                include_artist: bool = False,
                include_copyright: bool = False) -> dict:
    """按关键词搜标签，按使用次数从高到低返回。

    query 会做子串匹配（*q*），所以搜 "skirt" 能同时拿到 miniskirt /
    pleated_skirt 之类。画师和作品分类默认过滤掉——它们对出图的用处不如
    通用标签大，但需要时也能放开。
    """
    q = (query or "").strip()
    if not q:
        return {"ok": False, "message": "搜索词是空的"}
    # 中文词先换成英文标签再搜（Danbooru 只有英文标签）
    translated = translate_query(q)
    search_term = translated
    try:
        n = max(1, min(int(limit or 40), 100))
    except (TypeError, ValueError):
        n = 40

    params = {
        "search[name_matches]": f"*{search_term}*",
        "search[order]": "count",
        # 多取一些再按相关性裁剪，否则精确词会被一堆角色专属长标签挤掉
        "limit": str(min(200, n * 4)),
    }
    url = DANBOORU_TAGS + "?" + urllib.parse.urlencode(params, quote_via=urllib.parse.quote)
    try:
        data = _http_json(url)
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "message": f"联网搜索失败：{exc}"}

    if not isinstance(data, list):
        return {"ok": False, "message": "搜索接口返回了意外格式"}

    ql = search_term.lower()
    items = []
    for t in data:
        if not isinstance(t, dict):
            continue
        cat = t.get("category")
        if cat == 1 and not include_artist:
            continue
        if cat == 3 and not include_copyright:
            continue
        name = (t.get("name") or "").replace("_", " ").strip()
        if not name:
            continue
        # 过滤掉没人用的垃圾标签（大量 *q* 匹配到的是 0 次数的拼接串）
        if (t.get("post_count") or 0) < MIN_POST_COUNT:
            continue
        low = name.lower()
        # 相关性分层：完全一致 > 以搜索词开头 > 含搜索词；同层里越短越通用
        if low == ql:
            tier = 0
        elif low.startswith(ql):
            tier = 1
        elif low.endswith(" " + ql):
            tier = 2
        else:
            tier = 3
        items.append({
            "name": name,
            "category": cat,
            "categoryName": CATEGORY_NAMES.get(cat, str(cat)),
            "count": t.get("post_count") or 0,
            "_tier": tier,
            "_len": len(name),
        })

    items.sort(key=lambda it: (it["_tier"], it["_len"], -it["count"]))
    items = items[:n]
    for it in items:
        it.pop("_tier", None)
        it.pop("_len", None)

    return {"ok": True, "items": items, "source": "danbooru",
            "query": q, "translated": search_term}
