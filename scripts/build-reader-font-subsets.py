#!/usr/bin/env python3
"""构建期生成 Glint 阅读正文两款中文字体子集。

输出（apps/mobile/assets/fonts/）：
    GlintReaderKai-Regular.ttf       ← 霞鹜文楷 Regular（lxgw/LxgwWenKai）
    GlintReaderFangSong-Regular.ttf  ← 朱雀仿宋 Regular（TrionesType/zhuque）
    LICENSES.md                      ← OFL 1.1 合规归档

字表 = ASCII/Latin-1 ∪ GB2312 全集 ∪ 排版符号区。
保留源字体已有的目标码点与正文所需的 OpenType 排版特性。

子集坐标按下列每 em 单位数（UPEM）重新量化，以满足文件大小预算：
    楷体   1000 → 864
    朱雀仿宋 1000 → 300

用法（可从任意 cwd 运行）：
    python scripts/build-reader-font-subsets.py

原件只下载到系统临时目录，构建结束总是自动清理（不保留源文件）。
"""

from __future__ import annotations

import hashlib
import shutil
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.ttLib.scaleUpem import scale_upem
from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.cu2quPen import Cu2QuPen

REPO_ROOT = Path(__file__).resolve().parent.parent
FONT_DIR = REPO_ROOT / "apps" / "mobile" / "assets" / "fonts"

# 目标 2.5–3.5 MB，硬上限 4.95 MB（严格低于 check-arch.mjs 的 5,000,000 字节门禁）
SIZE_MIN = 2_500_000
SIZE_TARGET_MAX = 3_500_000
SIZE_HARD_MAX = 4_950_000

NOTO_SERIF_SC_PATH = (
    REPO_ROOT
    / "node_modules"
    / "@expo-google-fonts"
    / "noto-serif-sc"
    / "400Regular"
    / "NotoSerifSC_400Regular.ttf"
)
NOTO_SERIF_SC_COPYRIGHT = (
    "Copyright 2014-2021 Adobe (http://www.adobe.com/), with Reserved Font Name "
    "'Noto R' and 'Noto Serif'. Noto Serif SC 补缺字形按 SIL OFL 1.1 授权嵌入本 Modified Version。"
)

LXGW_TAG = "v1.530"
LXGW_URL = f"https://github.com/lxgw/LxgwWenKai/releases/download/{LXGW_TAG}/LXGWWenKai-Regular.ttf"
LXGW_SHA256 = "2d73eea94ad808999d90c0000c239a84a33b09d4bc6ab6c5b8bbf1eda8a7fc8b"
LXGW_LICENSE_URL = f"https://raw.githubusercontent.com/lxgw/LxgwWenKai/{LXGW_TAG}/OFL.txt"

ZHUQUE_TAG = "v0.212"
ZHUQUE_URL = (
    f"https://github.com/TrionesType/zhuque/releases/download/{ZHUQUE_TAG}/ZhuqueFangsong-{ZHUQUE_TAG}.zip"
)
ZHUQUE_SHA256 = "bb8b661a7643d2296a72d9d10530a00949419c4e527fb61783f73c2ba1a8c062"
ZHUQUE_LICENSE_URL = f"https://raw.githubusercontent.com/TrionesType/zhuque/{ZHUQUE_TAG}/LICENSE.txt"
ALEGREYA_COPYRIGHT = (
    "Copyright 2011 The Alegreya Project Authors (https://github.com/huertatipografica/Alegreya)"
)

LXGW_RFNS = "霞鹜, 霞鶩, 落霞孤鹜, 落霞孤鶩, LXGW"
BRIDGED_NOTE_PREFIX = "补字来源声明："
# 补字 donor 的版权说明（按 x["bridged"] 实际用到的 label 动态拼接，不硬编码未参与者）。
BRIDGED_DONOR_COPYRIGHTS = {
    "LXGW WenKai": "Copyright 2021-2026 LXGW",
    "Noto Serif SC": NOTO_SERIF_SC_COPYRIGHT,
}
# 缩小 glyf 坐标以减少文件体积，保留所有已收录码点。
# 单次坐标取整的最大误差在 28dp 下分别约为 0.017dp 与 0.047dp。
TARGET_UPEM = {"kai": 864, "fangsong": 300}

SOURCES = {
    "kai": {
        "family": "GlintReaderKaiRegular",
        "output": "GlintReaderKai-Regular.ttf",
        "url": LXGW_URL,
        "sha256": LXGW_SHA256,
        "license_url": LXGW_LICENSE_URL,
        "tag": LXGW_TAG,
        "repo": "lxgw/LxgwWenKai",
        "orig_name": "LXGWWenKai-Regular.ttf",
        "zip_member": None,
    },
    "fangsong": {
        "family": "GlintReaderFangSongRegular",
        "output": "GlintReaderFangSong-Regular.ttf",
        "url": ZHUQUE_URL,
        "sha256": ZHUQUE_SHA256,
        "license_url": ZHUQUE_LICENSE_URL,
        "tag": ZHUQUE_TAG,
        "repo": "TrionesType/zhuque",
        "orig_name": "ZhuqueFangsong-v0.212.zip",
        "zip_member": "ZhuqueFangsong-Regular.ttf",
    },
}


def die(msg: str):
    print(f"[error] {msg}", file=sys.stderr)
    raise SystemExit(1)


def build_gb2312_codes() -> set[int]:
    """GB2312 全集：0xA1..0xF7 区 × 0xA1..0xFE 位，跳过非法区位。"""
    codes: set[int] = set()
    for hi in range(0xA1, 0xF8):
        for lo in range(0xA1, 0xFF):
            try:
                ch = bytes([hi, lo]).decode("gb2312")
            except UnicodeDecodeError:
                continue
            codes.add(ord(ch))
    return codes


def build_typography_codes() -> set[int]:
    codes: set[int] = set()
    for start, end in (
        (0x2000, 0x206F),
        (0x3000, 0x303F),
        (0xFF01, 0xFF65),
    ):
        codes.update(range(start, end + 1))
    codes.update(ord(ch) for ch in "←↑→↓↔✓✔✕✗★☆")
    return codes


def build_ascii_latin_codes() -> set[int]:
    return set(range(0x20, 0x7F)) | set(range(0xA0, 0x100))


DEMO_BOOK_SCAN_DIRS = [
    (REPO_ROOT / "apps" / "mobile" / "assets" / "demo-books", {".json", ".txt", ".md", ".ts"}),
    (REPO_ROOT / "packages" / "core" / "assets" / "demo-books", {".json", ".txt", ".md", ".ts"}),
    (REPO_ROOT / "packages" / "core" / "src" / "demo-books", {".json", ".txt", ".md", ".ts"}),
]
DEMO_BOOK_SKIP_DIR_NAMES = {"node_modules", ".expo", "__typetests__"}
DEMO_BOOK_SKIP_CODES = {0x09, 0x0A, 0x0D}  # \t \n \r


def is_skipped_demo_code(code: int) -> bool:
    """跳过控制换行符与 PUA 私有区（与 check-serif-glyphs.mjs 的 isSkippedCodePoint 一致）。"""
    if code in DEMO_BOOK_SKIP_CODES:
        return True
    if 0xE000 <= code <= 0xF8FF:
        return True
    if 0xF0000 <= code <= 0x10FFFD:
        return True
    return False


def iter_demo_book_files(root: Path, exts: set[str]):
    """递归产出目录下指定扩展名的文件，跳过 DEMO_BOOK_SKIP_DIR_NAMES。"""
    for entry in sorted(root.iterdir(), key=lambda p: p.name):
        if entry.is_dir():
            if entry.name in DEMO_BOOK_SKIP_DIR_NAMES:
                continue
            yield from iter_demo_book_files(entry, exts)
        elif entry.is_file() and entry.suffix.lower() in exts:
            yield entry


def scan_demo_book_codes(include_cloud: bool = True) -> tuple[set[int], int, list[Path]]:
    """扫描内置示范书目录与云端书包字表（存在才扫），返回 (码点集合, 文件数, 文件列表)。"""
    codes: set[int] = set()
    files: list[Path] = []
    for root, exts in DEMO_BOOK_SCAN_DIRS:
        if not root.is_dir():
            continue
        for file_path in iter_demo_book_files(root, exts):
            try:
                text = file_path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError) as exc:
                die(f"无法以 UTF-8 读取 {file_path}：{exc}")
            files.append(file_path)
            for ch in text:
                code = ord(ch)
                if is_skipped_demo_code(code):
                    continue
                codes.add(code)

    # 云端书包去重字表（随 Git 追踪，必须存在且非空；读取时跳过首行 HEADER）。
    if include_cloud:
        cloud_charset_path = REPO_ROOT / "scripts" / "cloud-packs-charset.txt"
        if not cloud_charset_path.is_file():
            die(f"必需云端书包字表不存在：{cloud_charset_path}")
        try:
            text = cloud_charset_path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as exc:
            die(f"无法以 UTF-8 读取 {cloud_charset_path}：{exc}")
        charset_lines = text.splitlines()
        if charset_lines and charset_lines[0].startswith("# Glint Cloud Packs Charset"):
            charset_lines = charset_lines[1:]
        files.append(cloud_charset_path)
        valid_charset_chars = 0
        for line in charset_lines:
            for ch in line:
                code = ord(ch)
                if is_skipped_demo_code(code):
                    continue
                codes.add(code)
                if not ch.isspace():
                    valid_charset_chars += 1
        if valid_charset_chars == 0:
            die(f"云端书包字表为空（跳过首行 HEADER 后无有效字符）：{cloud_charset_path}")
    return codes, len(files), files


def download(url: str, dest: Path) -> None:
    print(f"下载：{url}")
    req = urllib.request.Request(url, headers={"User-Agent": "glint-reader-font-subset/1.0"})
    with urllib.request.urlopen(req, timeout=120) as resp, dest.open("wb") as f:
        shutil.copyfileobj(resp, f, length=1024 * 1024)


def verify_sha256(path: Path, expected: str) -> None:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    got = h.hexdigest()
    if got != expected:
        die(f"SHA-256 校验失败：{path.name}\n  期望 {expected}\n  实得 {got}")
    print(f"SHA-256 校验通过：{path.name}")


def update_font_names(font: TTFont, family: str, version: str, license_text: str) -> None:
    names = font["name"]
    local_names = {
        1: family, 2: "Regular", 3: f"{family};{version}", 4: family, 6: family,
        13: license_text, 14: "https://openfontlicense.org", 16: family, 17: "Regular",
    }
    # APK 只分发字体资源，license name record 同时携带完整版权与许可原文。
    names.names = [entry for entry in names.names if entry.nameID not in local_names]
    for name_id, value in local_names.items():
        names.setName(value, name_id, 3, 1, 0x409)


def subset_font(src: Path, dst: Path, unicodes: list[int]) -> None:
    font = TTFont(str(src))
    opts = subset.Options()
    # 阅读正文所需「必要」OpenType layout features：
    # ccmp/locl 字形构成与本地化；mark/mkmk 标点与符号定位；
    # vert/vertv2/vrt2 中文竖排；kern/liga/calt 西文排版；rlig 复杂文字连字。
    opts.layout_features = [
        "ccmp", "locl", "mark", "mkmk", "kern", "liga", "calt", "rlig",
        "vert", "vertv2", "vrt2",
    ]
    opts.name_IDs = ["*"]
    opts.name_legacy = True
    opts.name_languages = ["*"]
    opts.notdef_glyph = True
    opts.notdef_outline = True
    opts.recalc_timestamp = False
    opts.glyph_names = False
    opts.symbol_cmap = False
    opts.legacy_cmap = False

    subsetter = subset.Subsetter(options=opts)
    subsetter.populate(unicodes=unicodes)
    subsetter.subset(font)

    dst.parent.mkdir(parents=True, exist_ok=True)
    font.recalcTimestamp = False
    font.save(str(dst))
    font.close()


def pick_glyph_name(font: TTFont, base: str) -> str:
    """取一个当前 glyphOrder 中不冲突的 glyph 名。"""
    order = font.getGlyphOrder()
    existing = set(order)
    if base not in existing:
        return base
    index = 2
    while f"{base}.{index}" in existing:
        index += 1
    return f"{base}.{index}"


def bridge_glyphs(target: TTFont, donor: TTFont, codes: set[int], source_label: str) -> list[int]:
    """把 donor 字体中 codes 对应的 glyf 轮廓与 hmtx 度量复制进 target，
    返回实际补入的码点列表。仅处理 donor cmap 实际收录的码点；复合字形先解构
    （DecomposingRecordingPen）再经 TransformPen 缩放录入 TTGlyphPen。"""
    target_cmap_codes = set(target.getBestCmap() or {})
    todo = sorted(c for c in codes if c not in target_cmap_codes)
    if not todo:
        return []

    donor_cmap = donor.getBestCmap() or {}
    donor_glyph_set = donor.getGlyphSet()
    donor_upem = donor["head"].unitsPerEm
    target_upem = target["head"].unitsPerEm
    ratio = target_upem / donor_upem

    order = list(target.getGlyphOrder())
    glyf = target["glyf"]
    hmtx = target["hmtx"]
    brided: list[int] = []

    for code in todo:
        donor_glyph_name = donor_cmap.get(code)
        if donor_glyph_name is None:
            continue
        new_name = pick_glyph_name(target, f"uni{code:04X}")

        rec = DecomposingRecordingPen(donor_glyph_set)
        donor_glyph_set[donor_glyph_name].draw(rec)
        tt_pen = TTGlyphPen(None)
        rec.replay(TransformPen(tt_pen, (ratio, 0, 0, ratio, 0, 0)))
        glyph = tt_pen.glyph()
        glyph.recalcBounds(glyf)

        donor_aw, donor_lsb = donor["hmtx"][donor_glyph_name]
        aw = max(0, min(0xFFFF, round(donor_aw * ratio)))
        # lsb（hmtx 左旁距）为 int16，允许负值（如全形标点/括号向左探出），
        # 仅按有符号 16 位范围钳制，不得把负值夹到 0。
        lsb = max(-0x8000, min(0x7FFF, round(donor_lsb * ratio)))

        order.append(new_name)
        glyf.glyphs[new_name] = glyph
        hmtx.metrics[new_name] = (aw, lsb)
        for table in target["cmap"].tables:
            if table.isUnicode() and table.format in (4, 12):
                if code <= 0xFFFF:
                    table.cmap[code] = new_name
                elif table.format == 12:
                    table.cmap[code] = new_name
        brided.append(code)

    if brided:
        target.setGlyphOrder(order)
        glyf.glyphOrder = order
        print(f"  补字来源 {source_label}：{len(brided)} 个码点已桥接（UPEM {donor_upem} → {target_upem}）")
        preview = " ".join(f"U+{c:04X}" for c in brided[:24])
        more = "" if len(brided) <= 24 else f" …（共 {len(brided)} 个）"
        print(f"    补入码点：{preview}{more}")
    return brided


def bridge_cff_glyphs(target: TTFont, donor: TTFont, codes: set[int], source_label: str) -> list[int]:
    """CFF 轮廓 donor（如 Noto Serif SC）：经 Cu2QuPen 转二次贝塞尔后录入 glyf。"""
    target_cmap_codes = set(target.getBestCmap() or {})
    todo = sorted(c for c in codes if c not in target_cmap_codes)
    if not todo:
        return []

    donor_cmap = donor.getBestCmap() or {}
    donor_glyph_set = donor.getGlyphSet()
    donor_upem = donor["head"].unitsPerEm
    target_upem = target["head"].unitsPerEm
    ratio = target_upem / donor_upem

    order = list(target.getGlyphOrder())
    glyf = target["glyf"]
    hmtx = target["hmtx"]
    brided: list[int] = []

    for code in todo:
        donor_glyph_name = donor_cmap.get(code)
        if donor_glyph_name is None:
            continue
        new_name = pick_glyph_name(target, f"uni{code:04X}")

        rec = DecomposingRecordingPen(donor_glyph_set)
        donor_glyph_set[donor_glyph_name].draw(rec)
        tt_pen = TTGlyphPen(None)
        cu2qu = Cu2QuPen(tt_pen, max_err=1.0, reverse_direction=True)
        rec.replay(TransformPen(cu2qu, (ratio, 0, 0, ratio, 0, 0)))
        glyph = tt_pen.glyph()
        glyph.recalcBounds(glyf)

        donor_aw, donor_lsb = donor["hmtx"][donor_glyph_name]
        aw = max(0, min(0xFFFF, round(donor_aw * ratio)))
        # 同 bridge_glyphs：lsb 按 int16 有符号范围保留负值。
        lsb = max(-0x8000, min(0x7FFF, round(donor_lsb * ratio)))

        order.append(new_name)
        glyf.glyphs[new_name] = glyph
        hmtx.metrics[new_name] = (aw, lsb)
        for table in target["cmap"].tables:
            if table.isUnicode() and table.format in (4, 12):
                if code <= 0xFFFF:
                    table.cmap[code] = new_name
                elif table.format == 12:
                    table.cmap[code] = new_name
        brided.append(code)

    if brided:
        target.setGlyphOrder(order)
        glyf.glyphOrder = order
        print(f"  补字来源 {source_label}（CFF→glyf Cu2Qu 转换）：{len(brided)} 个码点已桥接")
        preview = " ".join(f"U+{c:04X}" for c in brided[:24])
        more = "" if len(brided) <= 24 else f" …（共 {len(brided)} 个）"
        print(f"    补入码点：{preview}{more}")
    return brided


def load_donor_font(donor_path: Path) -> TTFont:
    if not donor_path.is_file():
        die(f"补字 donor 字体不存在：{donor_path}")
    return TTFont(str(donor_path))


def bridge_missing_demo_codes(
    font: TTFont,
    missing_codes: set[int],
    donors: list[tuple[str, TTFont]],
) -> dict[str, list[int]]:
    """依次尝试 donors 补齐 missing_codes，返回 {来源标签: 实际补入码点列表}。"""
    remaining = set(missing_codes)
    bridged: dict[str, list[int]] = {}
    for label, donor in donors:
        if not remaining:
            break
        if "glyf" in donor:
            done = bridge_glyphs(font, donor, remaining, label)
        else:
            done = bridge_cff_glyphs(font, donor, remaining, label)
        if done:
            bridged[label] = done
            remaining -= set(done)
    return bridged


def extract_ofl_header(text: str) -> str:
    """提取许可证原文中 OFL 1.1 正文之前的完整版权/RFN 头。

    截取第一个独立的 "SIL OPEN FONT LICENSE" 标题行及其上方横线分隔符之前的
    全部内容（包含版权声明、Reserved Font Name 与 ADDITIONAL PERMISSION 说明），
    并去除首尾空白。找不到正文标题时返回空字符串。
    """
    lines = text.splitlines()
    for index, line in enumerate(lines):
        if "SIL OPEN FONT LICENSE" not in line:
            continue
        cut = index
        back = index - 1
        while back >= 0:
            stripped = lines[back].strip()
            if stripped and set(stripped) == {"-"}:
                cut = back
                back -= 1
                continue
            break
        return "\n".join(lines[:cut]).strip()
    return ""


def build_one(
    key: str,
    meta: dict,
    requested: set[int],
    gb2312: set[int],
    demo_codes: set[int],
    builtin_demo_codes: set[int],
    demo_file_count: int,
    donors: list[tuple[str, Path]],
    tmp: Path,
) -> dict:
    print(f"\n===== {meta['family']} =====")
    raw = tmp / meta["orig_name"]
    download(meta["url"], raw)
    verify_sha256(raw, meta["sha256"])
    source_bytes = raw.stat().st_size

    src_ttf = raw
    member = meta["zip_member"]
    if member is not None:
        src_ttf = tmp / Path(member).name
        with zipfile.ZipFile(raw) as archive, archive.open(member) as source, src_ttf.open("wb") as output:
            shutil.copyfileobj(source, output)
        print(f"zip 内命中：{member}")

    with TTFont(src_ttf) as source_font:
        source_cmap = set(source_font.getBestCmap() or {})
        source_upem = source_font["head"].unitsPerEm
    full_requested = requested | demo_codes
    present = full_requested & source_cmap
    absent = sorted(full_requested - source_cmap)
    missing_demo = sorted(demo_codes - source_cmap)
    print(f"请求码点 {len(full_requested)}（含内置书包/云端字表 {len(demo_codes)}），源字体命中 {len(present)}，缺失 {len(absent)}")
    if missing_demo:
        preview = " ".join(f"U+{c:04X}" for c in missing_demo[:20])
        more = "" if len(missing_demo) <= 20 else f" …（共 {len(missing_demo)} 个）"
        print(f"内置书包/云端字表必需且源字体物理缺失：{preview}{more}")

    out_path = tmp / "staged" / meta["output"]
    subset_font(src_ttf, out_path, sorted(present))

    # 子集完成后再桥接「内置书包必需且源字体物理缺失」的码点（此时仍为源 UPEM）。
    # 打开子集产物时 recalcTimestamp=False，保持产物可复现。
    with TTFont(out_path, recalcTimestamp=False) as font:
        donor_fonts = [(label, load_donor_font(path)) for label, path in donors]
        try:
            if key == "fangsong":
                # 仿宋：内置示范书原有缺字优先由 LXGW WenKai 补齐，保持原有补字归属；
                # 云端新增字表缺字（以及 LXGW 仍缺失的码点）由 Noto Serif SC 兜底桥接。
                lxgw_donor = [pair for pair in donor_fonts if pair[0] == "LXGW WenKai"]
                noto_donor = [pair for pair in donor_fonts if pair[0] == "Noto Serif SC"]
                builtin_missing = set(missing_demo) & builtin_demo_codes
                bridged_map = bridge_missing_demo_codes(font, builtin_missing, lxgw_donor)
                lxgw_done = {code for codes in bridged_map.values() for code in codes}
                remaining = set(missing_demo) - lxgw_done
                if remaining:
                    extra_bridged = bridge_missing_demo_codes(font, remaining, noto_donor)
                    for label, codes in extra_bridged.items():
                        bridged_map.setdefault(label, []).extend(codes)
            else:
                bridged_map = bridge_missing_demo_codes(font, set(missing_demo), donor_fonts)
        finally:
            for _, donor in donor_fonts:
                donor.close()
        upem = TARGET_UPEM[key]
        scale_upem(font, upem)
        license_text = (tmp / f"license_{key}.txt").read_text(encoding="utf-8").rstrip()
        if key == "fangsong":
            license_text = f"{ALEGREYA_COPYRIGHT}\n{license_text}"
            if "LXGW WenKai" in bridged_map:
                # 仿宋补字来源为 LXGW WenKai：其 OFL.txt 头部含 LXGW 与 Fontworks Klee
                # 版权及 RFN/ADDITIONAL PERMISSION 声明，按 OFL 1.1 第 2 条随补字一并保留。
                kai_header = extract_ofl_header(
                    (tmp / "license_kai.txt").read_text(encoding="utf-8")
                )
                if not kai_header:
                    die("无法从 license_kai.txt 提取 LXGW/Klee 版权与 RFN 头")
                license_text = (
                    f"{license_text}\n\n"
                    f"LXGW WenKai 版权与 RFN 声明（补字来源）：\n{kai_header}"
                )
        if "Noto Serif SC" in bridged_map:
            # Noto Serif SC 补缺字形：按 OFL 1.1 第 2 条随补字保留完整版权、RFN 与许可声明。
            license_text = (
                f"{license_text}\n\n"
                f"Noto Serif SC 版权与 RFN 声明（补字来源）：\n{NOTO_SERIF_SC_COPYRIGHT}"
            )
        for label, codes in bridged_map.items():
            license_text = (
                f"{license_text}\n"
                f"{BRIDGED_NOTE_PREFIX}{label}：共 {len(codes)} 个码点"
                f"（{' '.join(f'U+{c:04X}' for c in codes)}）。{label} 字形按 SIL OFL 1.1 授权嵌入本 Modified Version，未触发任何 Reserved Font Name。"
            )
        update_font_names(font, meta["family"], meta["tag"], license_text)
        font.save(out_path)

    out_bytes = out_path.stat().st_size
    with TTFont(out_path) as font:
        out_cmap = set(font.getBestCmap() or {})
        fam_names = {font["name"].getDebugName(i) for i in (1, 4, 6, 16)}
    if not present or not present <= out_cmap:
        die(f"子集丢失已收录目标码点：{meta['output']}")
    still_missing = sorted(demo_codes - out_cmap)
    if still_missing:
        preview = " ".join(f"U+{c:04X}" for c in still_missing[:20])
        die(f"{meta['output']} 内置书包/云端字表码点仍未补齐：{preview}")
    if fam_names != {meta['family']}:
        die(f"字体内部名称校验失败：{sorted(fam_names)}")
    if out_bytes > SIZE_HARD_MAX:
        die(f"{meta['output']} 为 {out_bytes:,} 字节，超过硬上限 {SIZE_HARD_MAX:,}")

    covered = len(present & out_cmap)
    gb_in_source = len(gb2312 & source_cmap)
    gb_covered = len(gb2312 & out_cmap)
    coverage = covered / len(present) * 100.0
    print(f"源文件字节数：{source_bytes:,}（{meta['orig_name']}）")
    print(f"产物字节数：{out_bytes:,}")
    print(f"UPEM：{source_upem} → {upem}（28dp 时单次取整误差 ≤ {14 / upem:.4f}dp）")
    print(f"目标码点保留：{covered}/{len(present)} = {coverage:.2f}%")
    print(f"GB2312：{gb_covered}/{len(gb2312)} = {gb_covered / len(gb2312):.2%}，"
          f"保留源字体已有的 {gb_in_source} 个码点")
    if not (SIZE_MIN <= out_bytes <= SIZE_TARGET_MAX):
        print(f"产物超出目标区间 {SIZE_MIN:,}–{SIZE_TARGET_MAX:,} 字节，符合硬上限。")

    return {
        "key": key,
        "family": meta["family"],
        "output": meta["output"],
        "src_bytes": source_bytes,
        "out_bytes": out_bytes,
        "present": len(present),
        "covered": covered,
        "coverage": coverage,
        "gb_all": len(gb2312),
        "gb_in_source": gb_in_source,
        "gb_covered": gb_covered,
        "cmap_total": len(out_cmap),
        "upem": upem,
        "absent": absent,
        "demo_codes": len(demo_codes),
        "demo_file_count": demo_file_count,
        "missing_demo": missing_demo,
        "bridged": bridged_map,
    }


def write_licenses(tmp: Path, results: list[dict], demo_file_count: int) -> None:
    kai_lic = (tmp / "license_kai.txt").read_text(encoding="utf-8")
    zq_lic = (tmp / "license_fangsong.txt").read_text(encoding="utf-8")
    r = {x["key"]: x for x in results}

    def table_row(key: str) -> str:
        m = SOURCES[key]
        x = r[key]
        return (
            f"| {m['family']} | {m['repo']}@{m['tag']} | {m['orig_name']} | "
            f"{x['src_bytes']:,} | {m['output']} | {x['out_bytes']:,} | "
            f"{x['upem']} |"
        )

    def bridged_section(key: str) -> list[str]:
        x = r[key]
        if not x["bridged"]:
            return []
        lines = ["", f"#### {x['family']} 补字来源声明", ""]
        lines.append(
            f"内置示范书与云端书包字表（共 {demo_file_count} 个文件）必需、但上游源字体物理未收录的"
            f" {len(x['missing_demo'])} 个码点，已按下列来源补入："
        )
        for label, codes in x["bridged"].items():
            preview = " ".join(f"`U+{c:04X}`" for c in codes)
            lines.append(f"- 补自 **{label}**，共 {len(codes)} 个码点：{preview}")
        # 按 x["bridged"] 实际用到的 donor 动态拼接版权说明（R3-M04）：
        # 仅列出真实参与补字的来源，不硬编码未实际参与的字体。
        donor_credits = "；".join(
            f"{label}：{BRIDGED_DONOR_COPYRIGHTS[label]}"
            for label in x["bridged"]
            if label in BRIDGED_DONOR_COPYRIGHTS
        )
        lines.append(
            f"以上补缺字形均来自 SIL OFL 1.1 授权字体（{donor_credits}），"
            "以 Modified Version 形式嵌入，未触发任何 Reserved Font Name。"
        )
        return lines

    lines = [
        "# Reader Font Licenses",
        "",
        "本目录下阅读正文字体子集均以 SIL Open Font License 1.1（OFL 1.1）授权，",
        "由官方发行版本裁剪生成。以下为完整 OFL 1.1 原文、来源与 Reserved Font Name（RFN）说明。",
        "",
        "## 来源与产物",
        "",
        "| 内部 family | 上游仓库@tag | 原始文件名 | 原始字节 | 产物文件 | 产物字节 | 目标 UPEM |",
        "|---|---|---|---|---|---|---|",
        table_row("kai"),
        table_row("fangsong"),
        "",
        "为满足资源大小预算，脚本使用 fontTools `scale_upem` 重新量化轮廓坐标。",
        "按 28dp 字号换算，楷体与仿宋的单次坐标取整误差分别不超过 0.017dp 与 0.047dp。",
        "上述两份阅读正文字体 TTF（楷体与仿宋）的 OpenType `name` 表也保存完整版权声明及 OFL 1.1 文本。",
        "",
        "### 霞鹜文楷（LXGW WenKai）",
        "",
        f"- 上游：<https://github.com/lxgw/LxgwWenKai>，发行 tag `{LXGW_TAG}`",
        f"- 原始文件：`LXGWWenKai-Regular.ttf`（sha256 `{LXGW_SHA256}`）",
        f"- 许可证原文：<https://raw.githubusercontent.com/lxgw/LxgwWenKai/{LXGW_TAG}/OFL.txt>",
        "- 版权：Copyright 2021-2026 LXGW；含 Fontworks Klee（Copyright 2020 The Klee Project Authors）",
        f"- RFN：`{LXGW_RFNS}`。本项目子集为 Modified Version，内部 family 重命名为",
        "  `GlintReaderKaiRegular`，未使用任何保留字体名，符合 OFL 1.1 第 3 条。",
        "",
        "### 朱雀仿宋（Zhuque Fangsong）",
        "",
        f"- 上游：<https://github.com/TrionesType/zhuque>，发行 tag `{ZHUQUE_TAG}`",
        f"- 原始文件：`ZhuqueFangsong-{ZHUQUE_TAG}.zip`（sha256 `{ZHUQUE_SHA256}`）",
        f"  压缩包内的字体为 `{SOURCES['fangsong']['zip_member']}`。",
        f"- 许可证原文：<https://raw.githubusercontent.com/TrionesType/zhuque/{ZHUQUE_TAG}/LICENSE.txt>",
        "- 版权：Copyright (c) 2023, Zhejiang JadeFoci Techonology Co. LTD (https://www.jadefoci.com/)",
        f"- 西文与部分符号源自 Alegreya，同按 OFL 1.1 授权。{ALEGREYA_COPYRIGHT}。",
        "  <https://github.com/TrionesType/zhuque/blob/v0.212/README.md> · "
        "<https://github.com/huertatipografica/Alegreya/blob/master/OFL.txt>",
        "- RFN 说明：朱雀仿宋 v0.212 的 LICENSE.txt 原文为标准 OFL 1.1 文本，未附带",
        "  \"with Reserved Font Name\" 声明，即上游未保留任何 Reserved Font Name。",
        "  本项目子集为 Modified Version，内部 family 重命名为 `GlintReaderFangSongRegular`，",
        "  不涉及任何 RFN 限制；OFL 1.1 第 2、5 条（保留版权与许可证声明、整体同许可分发）照常适用。",
        *bridged_section("kai"),
        *bridged_section("fangsong"),
        *(
            [
                "",
                "### Noto Serif SC（补字来源）",
                "",
                "- 上游：Noto Serif SC（`@expo-google-fonts/noto-serif-sc`，SIL OFL 1.1）。",
                f"- 版权与 RFN 声明：{NOTO_SERIF_SC_COPYRIGHT}",
                "- 本项目仅在子集构建期提取物理缺失字形并按 Modified Version 嵌入，内部 family 已重命名为",
                "  `GlintReaderKaiRegular` / `GlintReaderFangSongRegular`，",
                "  未使用 `Noto R` / `Noto Serif` 等保留字体名，符合 OFL 1.1 第 3 条。",
            ]
            if any("Noto Serif SC" in item["bridged"] for item in results)
            else []
        ),
        "",
        "裁剪字表覆盖 ASCII、Latin-1、GB2312 与排版标点中上游已有的码点。",
        "保留阅读正文所需 OpenType layout features（ccmp/locl/mark/mkmk/kern/liga/calt/rlig/vert/vertv2/vrt2）。",
        "",
        "---",
        "",
        "## OFL 1.1 原文（霞鹜文楷 OFL.txt）",
        "",
        "```text",
        kai_lic.rstrip(),
        "```",
        "",
        "---",
        "",
        "## OFL 1.1 原文（朱雀仿宋 LICENSE.txt）",
        "",
        "```text",
        zq_lic.rstrip(),
        "```",
    ]
    out = tmp / "staged" / "LICENSES.md"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    print("已生成 LICENSES.md")


def main() -> int:
    gb2312 = build_gb2312_codes()
    requested = build_ascii_latin_codes() | gb2312 | build_typography_codes()
    builtin_demo_codes, _, _ = scan_demo_book_codes(include_cloud=False)
    demo_codes, demo_file_count, _ = scan_demo_book_codes(include_cloud=True)
    print(f"内置示范书与云端字表扫描：{demo_file_count} 个文件，{len(demo_codes)} 个非跳过码点并入字表")
    if not NOTO_SERIF_SC_PATH.is_file():
        die(f"补字回退 donor 字体不存在：{NOTO_SERIF_SC_PATH}")
    results: list[dict] = []
    with tempfile.TemporaryDirectory(prefix="glint-reader-fonts-") as workdir:
        tmp = Path(workdir)
        for key, meta in SOURCES.items():
            download(meta["license_url"], tmp / f"license_{key}.txt")
            if key == "kai":
                # 楷体：自身即 LXGW，物理缺字仅回退 Noto Serif SC 补入。
                donors: list[tuple[str, Path]] = [("Noto Serif SC", NOTO_SERIF_SC_PATH)]
            else:
                # 仿宋：内置示范书缺字由 LXGW WenKai 补齐（kai 构建时已下载到 tmp，直接复用），
                # 云端新增字表缺字与 LXGW 仍缺失的码点由 Noto Serif SC 兜底（兼容 glyf 与 CFF→Cu2Qu）。
                donors = [
                    ("LXGW WenKai", tmp / SOURCES["kai"]["orig_name"]),
                    ("Noto Serif SC", NOTO_SERIF_SC_PATH),
                ]
            results.append(
                build_one(
                    key, meta, requested, gb2312, demo_codes, builtin_demo_codes, demo_file_count, donors, tmp
                )
            )
        write_licenses(tmp, results, demo_file_count)

        FONT_DIR.mkdir(parents=True, exist_ok=True)
        for name in [*(item["output"] for item in results), "LICENSES.md"]:
            target = FONT_DIR / name
            shutil.copy2(tmp / "staged" / name, target)
            print(f"写入 {target.relative_to(REPO_ROOT)}（{target.stat().st_size:,} B）")
    print("已清理临时源文件")

    print("\n===== 汇总 =====")
    for x in results:
        print(
            f"{x['family']}: 产物 {x['out_bytes']:,} 字节, UPEM {x['upem']}, "
            f"覆盖率 {x['coverage']:.2f}% ({x['covered']}/{x['present']}), "
            f"GB2312 源可用 {x['gb_covered']}/{x['gb_in_source']}"
            f"（全集 {x['gb_covered']}/{x['gb_all']}）, cmap 总数 {x['cmap_total']}"
        )
        if x["absent"]:
            preview = " ".join(f"U+{c:04X}" for c in x["absent"][:20])
            more = "" if len(x["absent"]) <= 20 else f" …（共 {len(x['absent'])} 个）"
            print(f"  源字体缺失码点：{preview}{more}")
        if x["bridged"]:
            for label, codes in x["bridged"].items():
                preview = " ".join(f"U+{c:04X}" for c in codes[:12])
                more = "" if len(codes) <= 12 else f" …（共 {len(codes)} 个）"
                print(f"  补字（{label}）：{len(codes)} 个 → {preview}{more}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
