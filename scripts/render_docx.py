#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""render_docx.py <input.json> <out.docx>

CourseTrace 的 Word 渲染器。输入是已经经过事实引用校验的结构化笔记，
本脚本只负责排版，不生成任何课程结论。
"""
import json
import re
import sys
from datetime import datetime

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

NAVY = RGBColor(0x18, 0x3B, 0x5E)
BLUE = RGBColor(0x1F, 0x5F, 0x8B)
MUTED = RGBColor(0x65, 0x70, 0x7A)
OK = RGBColor(0x17, 0x7B, 0x53)
WARN = RGBColor(0xA8, 0x67, 0x14)
DANGER = RGBColor(0xB6, 0x3F, 0x36)


def set_font(run, name="Calibri", east="微软雅黑", size=None, bold=None, color=None, italic=None):
    run.font.name = name
    rpr = run._element.get_or_add_rPr()
    rpr.get_or_add_rFonts().set(qn("w:eastAsia"), east)
    if size is not None:
        run.font.size = Pt(size)
    if bold is not None:
        run.bold = bold
    if italic is not None:
        run.italic = italic
    if color is not None:
        run.font.color.rgb = color


def shade(cell, color="EAF1F8"):
    tc_pr = cell._tc.get_or_add_tcPr()
    shd = tc_pr.find(qn("w:shd"))
    if shd is None:
        shd = OxmlElement("w:shd")
        tc_pr.append(shd)
    shd.set(qn("w:fill"), color)


def set_cell_text(cell, text, size=9, bold=False, color=None, east="微软雅黑"):
    cell.text = ""
    p = cell.paragraphs[0]
    p.paragraph_format.space_after = Pt(2)
    r = p.add_run(str(text or "—"))
    set_font(r, "Calibri", east, size, bold, color)


def add_hyperlink(paragraph, url, text="打开 B 站原视频"):
    part = paragraph.part
    rel_id = part.relate_to(url, "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink", is_external=True)
    hyperlink = OxmlElement("w:hyperlink")
    hyperlink.set(qn("r:id"), rel_id)
    r = OxmlElement("w:r")
    rpr = OxmlElement("w:rPr")
    color = OxmlElement("w:color")
    color.set(qn("w:val"), "1F5F8B")
    underline = OxmlElement("w:u")
    underline.set(qn("w:val"), "single")
    rpr.append(color)
    rpr.append(underline)
    r.append(rpr)
    t = OxmlElement("w:t")
    t.text = text
    r.append(t)
    hyperlink.append(r)
    paragraph._p.append(hyperlink)


def add_field(paragraph, instruction):
    run = paragraph.add_run()
    fld_begin = OxmlElement("w:fldChar")
    fld_begin.set(qn("w:fldCharType"), "begin")
    instr = OxmlElement("w:instrText")
    instr.set(qn("xml:space"), "preserve")
    instr.text = instruction
    fld_sep = OxmlElement("w:fldChar")
    fld_sep.set(qn("w:fldCharType"), "separate")
    fld_end = OxmlElement("w:fldChar")
    fld_end.set(qn("w:fldCharType"), "end")
    run._r.append(fld_begin)
    run._r.append(instr)
    run._r.append(fld_sep)
    run._r.append(fld_end)


def new_document(title):
    doc = Document()
    section = doc.sections[0]
    section.top_margin = Cm(2.1)
    section.bottom_margin = Cm(1.9)
    section.left_margin = Cm(2.2)
    section.right_margin = Cm(2.2)
    normal = doc.styles["Normal"]
    normal.font.name = "Calibri"
    normal.font.size = Pt(10.5)
    normal.element.get_or_add_rPr().get_or_add_rFonts().set(qn("w:eastAsia"), "微软雅黑")
    normal.paragraph_format.space_after = Pt(5)
    normal.paragraph_format.line_spacing = 1.18
    for name, size, color in (("Title", 25, NAVY), ("Heading 1", 19, NAVY), ("Heading 2", 14, BLUE), ("Heading 3", 11.5, NAVY)):
        style = doc.styles[name]
        style.font.name = "Calibri"
        style.font.size = Pt(size)
        style.font.color.rgb = color
        style.element.get_or_add_rPr().get_or_add_rFonts().set(qn("w:eastAsia"), "微软雅黑")
    header = section.header.paragraphs[0]
    header.alignment = WD_ALIGN_PARAGRAPH.RIGHT
    hr = header.add_run("CourseTrace  ·  自动生成的学习资料")
    set_font(hr, "Calibri", "微软雅黑", 8, False, MUTED)
    footer = section.footer.paragraphs[0]
    footer.alignment = WD_ALIGN_PARAGRAPH.CENTER
    fr = footer.add_run("第 ")
    set_font(fr, "Calibri", "微软雅黑", 8, False, MUTED)
    add_field(footer, "PAGE")
    fr2 = footer.add_run(" 页  ·  仅供学习整理，请以课程讲解为准")
    set_font(fr2, "Calibri", "微软雅黑", 8, False, MUTED)
    core = doc.core_properties
    core.title = title
    core.author = "CourseTrace"
    core.comments = "由结构化证据笔记自动生成；编辑此文件不会反写事实库。"
    return doc


def para(doc, text="", style=None, size=10.5, bold=False, color=None, italic=False):
    p = doc.add_paragraph(style=style)
    r = p.add_run(str(text))
    set_font(r, "Calibri", "微软雅黑", size, bold, color, italic)
    return p


def callout(doc, heading, lines, fill="EAF1F8", accent=NAVY):
    table = doc.add_table(rows=1, cols=1)
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    cell = table.cell(0, 0)
    shade(cell, fill)
    cell.text = ""
    p = cell.paragraphs[0]
    p.paragraph_format.space_before = Pt(6)
    r = p.add_run(heading)
    set_font(r, "Calibri", "微软雅黑", 10, True, accent)
    for line in lines:
        p2 = cell.add_paragraph()
        p2.paragraph_format.space_after = Pt(3)
        r2 = p2.add_run(str(line))
        set_font(r2, "Calibri", "微软雅黑", 10)
    cell.add_paragraph()
    return table


def table(doc, headers, rows, widths=None):
    t = doc.add_table(rows=1, cols=len(headers))
    t.style = "Table Grid"
    t.alignment = WD_TABLE_ALIGNMENT.CENTER
    for i, h in enumerate(headers):
        cell = t.rows[0].cells[i]
        shade(cell, "DCE8F3")
        set_cell_text(cell, h, 9, True, NAVY)
    tr_pr = t.rows[0]._tr.get_or_add_trPr()
    tr_pr.append(OxmlElement("w:tblHeader"))
    tr_pr.append(OxmlElement("w:cantSplit"))
    for row in rows:
        new_row = t.add_row()
        new_row._tr.get_or_add_trPr().append(OxmlElement("w:cantSplit"))
        cells = new_row.cells
        for i, value in enumerate(row):
            set_cell_text(cells[i], value, 9)
    if widths:
        for row in t.rows:
            for i, width in enumerate(widths):
                row.cells[i].width = Cm(width)
    doc.add_paragraph()
    return t


def add_meta(doc, items):
    p = doc.add_paragraph()
    for i, (k, v) in enumerate(items):
        if i:
            sep = p.add_run("   ·   ")
            set_font(sep, size=9, color=MUTED)
        r1 = p.add_run(f"{k}  ")
        set_font(r1, size=8.5, color=MUTED)
        r2 = p.add_run(str(v or "—"))
        set_font(r2, size=9.5, bold=False)
    return p


def add_citations(doc, citations):
    if not citations:
        return
    for c in citations:
        p = doc.add_paragraph()
        p.paragraph_format.left_indent = Cm(0.55)
        p.paragraph_format.space_after = Pt(1)
        r = p.add_run(f"↳ {c.get('label','来源')}  ")
        set_font(r, size=8, color=BLUE, bold=True)
        r2 = p.add_run(f"“{c.get('text','')}”")
        set_font(r2, size=8, color=MUTED)


VERIFICATION_LABELS = {
    "verified": ("证据已核验", OK),
    "revised": ("部分结论已修订", OK),
    "needs_review": ("部分结论待核对", WARN),
    "failed": ("证据校验未完成", DANGER),
    "skipped": ("尚未核验", MUTED),
    "unavailable": ("尚未核验", MUTED),
    "disabled": ("尚未核验", MUTED),
}
CLAIM_STATUS_LABELS = {
    "supported": "有证据支持",
    "partial": "部分支持",
    "unsupported": "证据不足",
    "contradicted": "与证据矛盾",
    "unverified": "未核验",
    "removed": "已移除",
}


def clip_text(value, max_len=90):
    text = re.sub(r"\s+", " ", str(value or "")).strip()
    return text[:max_len] + ("…" if len(text) > max_len else "")


def verification_bits(summary):
    s = summary or {}
    bits = []
    if s.get("total"):
        bits.append(f"共 {s['total']} 条")
    if s.get("revised"):
        bits.append(f"已修订 {s['revised']} 条")
    if s.get("removed"):
        bits.append(f"已移除 {s['removed']} 条")
    for key, label in (("partial", "部分支持"), ("unsupported", "证据不足"), ("unverified", "未核验"), ("contradicted", "与证据矛盾")):
        if s.get(key):
            bits.append(f"{label} {s[key]} 条")
    return " · ".join(bits)


def verification_flag(v):
    if not isinstance(v, dict):
        return None
    status = v.get("status")
    if status == "partial":
        return ("部分支持", WARN)
    if status == "unsupported":
        return ("证据不足", WARN)
    if status == "unverified":
        return ("未核验", DANGER)
    if status == "contradicted":
        return ("与证据矛盾", DANGER)
    if v.get("repair") == "revised":
        return ("已修订", BLUE)
    return None


def add_verification_line(doc, verification):
    v = verification if isinstance(verification, dict) else {}
    status = v.get("status") or ""
    label, color = VERIFICATION_LABELS.get(status, ("尚未核验", MUTED))
    bits = verification_bits(v.get("summary")) if status else ""
    p = doc.add_paragraph()
    r0 = p.add_run("证据核验：")
    set_font(r0, size=9, color=MUTED)
    r1 = p.add_run(label + (f"  ·  {bits}" if bits else ""))
    set_font(r1, size=9.5, bold=True, color=color)
    if status in ("verified", "revised", "needs_review", "failed"):
        r2 = p.add_run("（模型辅助核验，可能存在误差）")
        set_font(r2, size=8, color=MUTED)
    return p


def add_verification_details(doc, verification, max_items=5):
    v = verification if isinstance(verification, dict) else {}
    claims = v.get("claims") or []
    flagged = [
        c for c in claims
        if isinstance(c, dict) and not c.get("removed")
        and (c.get("status") in ("partial", "unsupported", "unverified", "contradicted") or c.get("repair") == "failed")
    ]
    if not flagged:
        return
    doc.add_heading("待核对结论", level=2)
    para(doc, "以下结论的证据支持不充分或尚未核验，请对照原视频核实；核验为模型辅助检查，不是数学证明。", size=8.8, color=MUTED)
    for c in flagged[:max_items]:
        status = CLAIM_STATUS_LABELS.get(c.get("status"), "待核对")
        reason = c.get("reason") or ""
        text = c.get("finalText") or c.get("originalText") or ""
        line = f"{c.get('location') or '结论'}：{clip_text(text, 70)}（{status}"
        if reason:
            line += f"：{clip_text(reason, 50)}"
        line += "）"
        p = doc.add_paragraph(style="List Bullet")
        p.paragraph_format.space_after = Pt(1)
        set_font(p.add_run(line), size=8.8, color=MUTED)
    if len(flagged) > max_items:
        para(doc, f"另有 {len(flagged) - max_items} 条待核对结论，请在控制台查看完整校验记录。", size=8.5, color=MUTED)


def add_point(doc, item, style="List Bullet"):
    p = doc.add_paragraph(style=style)
    r = p.add_run(item.get("text", ""))
    set_font(r, size=10.2)
    if item.get("aside"):
        extra = p.add_run("  补充：" + item["aside"])
        set_font(extra, size=9.2, color=MUTED, italic=True)
    flag = verification_flag(item.get("verification"))
    if flag:
        label, color = flag
        mark = p.add_run("  [" + label + "]")
        set_font(mark, size=8, color=color, bold=True)


def plain_inline(value):
    text = str(value or "")
    text = re.sub(r"\*\*(.+?)\*\*", r"\1", text)
    text = re.sub(r"__(.+?)__", r"\1", text)
    text = re.sub(r"`([^`]+)`", r"\1", text)
    return text.strip()


def split_table_row(line):
    value = str(line or "").strip()
    if value.startswith("|"):
        value = value[1:]
    if value.endswith("|"):
        value = value[:-1]
    return [plain_inline(cell.strip()) for cell in value.split("|")]


def is_table_separator(line):
    value = str(line or "").strip()
    return "|" in value and "-" in value and bool(re.fullmatch(r"[|\s:-]+", value))


def is_rich_block_start(lines, index):
    line = lines[index] if index < len(lines) else ""
    if not line.strip():
        return True
    if re.match(r"^\s{0,3}(```|#{2,4}\s|[-*+]\s+|\d+[.)]\s+|>\s?)", line):
        return True
    return "|" in line and is_table_separator(lines[index + 1] if index + 1 < len(lines) else "")


def parse_rich_text(markdown):
    lines = str(markdown or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")
    blocks = []
    index = 0
    while index < len(lines):
        line = lines[index]
        if not line.strip():
            index += 1
            continue
        fence = re.match(r"^\s{0,3}```([\w.+#-]*)\s*$", line)
        if fence:
            index += 1
            code = []
            while index < len(lines) and not re.match(r"^\s{0,3}```\s*$", lines[index]):
                code.append(lines[index])
                index += 1
            if index < len(lines):
                index += 1
            blocks.append({"type": "code", "language": fence.group(1) or "", "text": "\n".join(code)})
            continue
        heading = re.match(r"^\s{0,3}(#{2,4})\s+(.+?)\s*$", line)
        if heading:
            blocks.append({"type": "heading", "level": len(heading.group(1)), "text": plain_inline(heading.group(2))})
            index += 1
            continue
        next_line = lines[index + 1] if index + 1 < len(lines) else ""
        if "|" in line and is_table_separator(next_line):
            headers = split_table_row(line)
            if len(headers) >= 2:
                index += 2
                rows = []
                while index < len(lines) and lines[index].strip() and "|" in lines[index]:
                    cells = split_table_row(lines[index])
                    rows.append([cells[i] if i < len(cells) else "" for i in range(len(headers))])
                    index += 1
                blocks.append({"type": "table", "headers": headers, "rows": rows})
                continue
        unordered = re.match(r"^\s{0,3}[-*+]\s+(.+)$", line)
        if unordered:
            items = []
            while index < len(lines):
                item = re.match(r"^\s{0,3}[-*+]\s+(.+)$", lines[index])
                if not item:
                    break
                items.append(plain_inline(item.group(1)))
                index += 1
            blocks.append({"type": "list", "ordered": False, "items": items})
            continue
        ordered = re.match(r"^\s{0,3}\d+[.)]\s+(.+)$", line)
        if ordered:
            items = []
            while index < len(lines):
                item = re.match(r"^\s{0,3}\d+[.)]\s+(.+)$", lines[index])
                if not item:
                    break
                items.append(plain_inline(item.group(1)))
                index += 1
            blocks.append({"type": "list", "ordered": True, "items": items})
            continue
        if re.match(r"^\s{0,3}>\s?", line):
            quote = []
            while index < len(lines) and re.match(r"^\s{0,3}>\s?", lines[index]):
                quote.append(plain_inline(re.sub(r"^\s{0,3}>\s?", "", lines[index])))
                index += 1
            blocks.append({"type": "quote", "text": "\n".join(quote)})
            continue
        paragraph = []
        while index < len(lines) and not is_rich_block_start(lines, index):
            paragraph.append(plain_inline(lines[index]))
            index += 1
        if paragraph:
            blocks.append({"type": "paragraph", "text": "\n".join(paragraph)})
        else:
            index += 1
    return blocks


def add_rich_text(doc, markdown):
    for block in parse_rich_text(markdown):
        if block["type"] == "paragraph":
            p = doc.add_paragraph()
            set_font(p.add_run(block["text"]), size=9.8)
        elif block["type"] == "heading":
            doc.add_heading(block["text"], level=3 if block["level"] <= 2 else 4)
        elif block["type"] == "list":
            for i, item in enumerate(block["items"], 1):
                p = doc.add_paragraph(style="List Bullet") if not block["ordered"] else doc.add_paragraph()
                if block["ordered"]:
                    p.paragraph_format.left_indent = Cm(0.6)
                    item = f"{i}. {item}"
                set_font(p.add_run(item), size=9.6)
        elif block["type"] == "code":
            p = doc.add_paragraph()
            p.paragraph_format.left_indent = Cm(0.3)
            p_pr = p._p.get_or_add_pPr()
            shd = OxmlElement("w:shd")
            shd.set(qn("w:val"), "clear")
            shd.set(qn("w:fill"), "EDF4EB")
            p_pr.append(shd)
            set_font(p.add_run(block["text"]), "Consolas", "微软雅黑", 8.8)
        elif block["type"] == "quote":
            p = doc.add_paragraph()
            p.paragraph_format.left_indent = Cm(0.45)
            set_font(p.add_run("▎ " + block["text"]), size=9.5, color=MUTED, italic=True)
        elif block["type"] == "table":
            columns = len(block["headers"])
            table(doc, block["headers"], block["rows"], widths=[max(2.0, 16.5 / columns)] * columns)


def add_extension(doc, item):
    p = doc.add_paragraph()
    label = p.add_run("拓展讲解（结合视频知识点 · AI 补充，非讲师原话）")
    set_font(label, size=9.5, color=BLUE, bold=True)
    if item.get("title"):
        title = p.add_run("  " + str(item["title"]))
        set_font(title, size=10, bold=True)
    flag = verification_flag(item.get("verification"))
    if flag:
        flag_label, flag_color = flag
        mark = p.add_run("  [" + flag_label + "]")
        set_font(mark, size=8, color=flag_color, bold=True)
    if item.get("body"):
        add_rich_text(doc, item["body"])
        return
    # 旧笔记没有 body，继续按原来的固定栏目渲染；新笔记不会生成这些栏目。
    if item.get("text"):
        q = doc.add_paragraph()
        key = q.add_run("它是什么：")
        set_font(key, size=9.5, color=BLUE, bold=True)
        value = q.add_run(item.get("text", ""))
        set_font(value, size=9.8)
    if item.get("advantages"):
        q = doc.add_paragraph()
        key = q.add_run("优点与适用：")
        set_font(key, size=9.5, color=BLUE, bold=True)
        for value_text in item["advantages"]:
            li = doc.add_paragraph(style="List Bullet")
            r = li.add_run(value_text)
            set_font(r, size=9.6)
    if item.get("howTo"):
        q = doc.add_paragraph()
        key = q.add_run("怎么做：")
        set_font(key, size=9.5, color=BLUE, bold=True)
        for i, value_text in enumerate(item["howTo"], 1):
            li = doc.add_paragraph()
            li.paragraph_format.left_indent = Cm(0.6)
            r = li.add_run(f"{i}. {value_text}")
            set_font(r, size=9.6)
    if item.get("example"):
        q = doc.add_paragraph()
        key = q.add_run("例子：")
        set_font(key, size=9.5, color=BLUE, bold=True)
        value = q.add_run(item["example"])
        set_font(value, size=9.8, color=MUTED)


def map_tree(doc, title, sections):
    """用真正的 Word 分层表格表现知识地图，而不是代码块。"""
    rows = [["课程", title, "根节点"]]
    for si, section in enumerate(sections, 1):
        rows.append([f"一级 {si}", section.get("title", ""), f"{len(section.get('points') or [])} 个要点"])
        for pi, point in enumerate(section.get("points") or [], 1):
            text = point.get("text", "")
            rows.append([f"二级 {si}.{pi}", text, "；".join(c.get("label", "") for c in point.get("citations") or []) or "—"])
    table(doc, ["层级", "知识节点", "视频位置"], rows, widths=[2.1, 10.6, 3.7])


def section_block(doc, section, heading_level=2):
    doc.add_heading(section.get("title") or "知识主题", level=heading_level)
    for point in section.get("points") or []:
        add_point(doc, point)
    for extension in section.get("extensions") or []:
        add_extension(doc, extension)


def collect_citations(note):
    found = {}
    groups = []
    groups.extend(note.get("sections") or [])
    groups.extend(note.get("pitfalls") or [])
    groups.extend(note.get("audienceInsights") or [])
    for group in groups:
        items = group.get("points") if isinstance(group.get("points"), list) else [group]
        if isinstance(group, dict) and isinstance(group.get("extensions"), list):
            items = list(items) + list(group["extensions"])
        for item in items:
            for c in item.get("citations") or []:
                found[c.get("id") or f"{c.get('label')}:{c.get('text')[:20]}"] = c
    return list(found.values())


def fmt_hms(ms):
    if ms is None:
        return ""
    s = max(0, int(round(float(ms) / 1000.0)))
    h, rem = divmod(s, 3600)
    m, sec = divmod(rem, 60)
    return f"{h}:{m:02d}:{sec:02d}" if h else f"{m:02d}:{sec:02d}"


def frame_coverage_row(c):
    status = c.get("frameStatus")
    if not status:
        return None
    code = str(status)
    if code == "available":
        detail = f"{c.get('frameItems', 0)} 处"
        rng = c.get("frameRange") or {}
        if rng.get("fromMs") is not None and rng.get("toMs") is not None:
            detail += f" · {fmt_hms(rng.get('fromMs'))}–{fmt_hms(rng.get('toMs'))}"
        return ["画面内容", "可用", detail]
    labels = {
        "failed": ("提取失败", "未计入"),
        "unavailable": ("本机不可用", "未计入"),
        "skipped": ("未采集", "未计入"),
        "empty": ("未识别到文字", "0 处"),
        "disabled": ("未启用", "—"),
        "not_collected": ("未采集", "—"),
    }
    label, detail = labels.get(code, ("未采集", "—"))
    return ["画面内容", label, detail]


def vlm_coverage_row(c):
    if "vlmStatus" not in c:
        return None
    code = str(c.get("vlmStatus") or "")
    if code == "available":
        detail = f"{c.get('vlmItems', 0)} 处"
        rng = c.get("vlmRange") or {}
        if rng.get("fromMs") is not None and rng.get("toMs") is not None:
            detail += f" · {fmt_hms(rng.get('fromMs'))}–{fmt_hms(rng.get('toMs'))}"
        return ["画面解读（AI）", "已取得", detail]
    labels = {
        "failed": ("调用失败", "未计入"),
        "unavailable": ("不可用", "未计入"),
        "empty": ("无有效输出", "0 处"),
        "disabled": ("未启用", "—"),
        "unconfigured": ("未配置", "—"),
        "skipped": ("未采集", "—"),
        "not_collected": ("未采集", "—"),
    }
    label, detail = labels.get(code, ("未采集", "—"))
    return ["画面解读（AI）", label, detail]


def coverage_table(doc, coverage):
    c = coverage or {}
    rows = [
        ["课程讲解内容", "可用" if c.get("transcriptAvailable") else "未取得", f"{c.get('transcriptSegments', 0)} 条片段"],
    ]
    frame_row = frame_coverage_row(c)
    if frame_row:
        rows.append(frame_row)
    vlm_row = vlm_coverage_row(c)
    if vlm_row:
        rows.append(vlm_row)
    rows.extend([
        ["视频简介", "可用" if c.get("descriptionAvailable") else "未取得或过短", "来自视频信息"],
        ["弹幕", "已取得" if c.get("danmakuAvailable") else "接口不可用", f"{c.get('danmakuItems', 0)} 条"],
        ["热评", "已取得" if c.get("commentsAvailable") else "接口不可用", f"{c.get('commentItems', 0)} 条"],
    ])
    table(doc, ["资料", "状态", "数量"], rows, widths=[3.2, 5.0, 8.2])
    if c.get("note"):
        para(doc, c["note"], size=9, color=MUTED, italic=True)


def render_video(doc, data):
    subject = data.get("subject") or {}
    video = data.get("video") or {}
    note = data.get("note") or {}
    doc.add_heading(data.get("title") or video.get("title") or "视频知识笔记", level=0)
    p = para(doc, f"学科：{subject.get('name') or '未分类'}  ·  课程时间：{video.get('date') or '—'}", size=10, color=BLUE)
    lesson = " · ".join(str(x) for x in (video.get("page"), video.get("part")) if x)
    add_meta(doc, [("UP 主", video.get("author")), ("时长", video.get("duration")), ("BV", video.get("bvid")), ("分 P", lesson)])
    if video.get("url"):
        add_hyperlink(doc.add_paragraph(), video["url"])
    add_verification_line(doc, note.get("verification"))
    if note.get("summary"):
        doc.add_heading("本期速览", level=1)
        callout(doc, "一句话抓住本课", [note["summary"]])
    if note.get("takeaways"):
        doc.add_heading("学完应当带走", level=1)
        for t in note["takeaways"]:
            add_point(doc, {"text": t})
    if note.get("sections"):
        doc.add_heading("知识地图", level=1)
        para(doc, "下面的树按“课程 → 主题 → 要点”展开；最后一列标出对应的视频位置，方便回到课程核对。", size=9, color=MUTED)
        map_tree(doc, video.get("title") or data.get("title") or "本课", note["sections"])
        doc.add_heading("知识详解", level=1)
        for section in note["sections"]:
            section_block(doc, section)
    if note.get("pitfalls"):
        doc.add_heading("易错点与辨析", level=1)
        for item in note["pitfalls"]:
            add_point(doc, item)
    if note.get("audienceInsights"):
        doc.add_heading("弹幕与评论在关注什么", level=1)
        para(doc, "这一节只概括观众的关注、疑问和分歧，不代表课程事实或全体观众意见。", size=9, color=MUTED)
        for item in note["audienceInsights"]:
            add_point(doc, item)
    if note.get("reviewQuestions"):
        doc.add_heading("复习与自测", level=1)
        for i, qa in enumerate(note["reviewQuestions"], 1):
            p = doc.add_paragraph()
            r = p.add_run(f"{i}. {qa.get('question','')}")
            set_font(r, size=10.5, bold=True)
            ans = doc.add_paragraph(style="List Bullet 2")
            label = ans.add_run("参考要点：")
            set_font(label, size=9.5, color=BLUE, bold=True)
            ar = ans.add_run(qa.get("answer", ""))
            set_font(ar, size=10)
    doc.add_page_break()
    doc.add_heading("资料覆盖与可信度", level=1)
    coverage_table(doc, data.get("coverage"))
    if data.get("coverage", {}).get("note"):
        callout(doc, "先看覆盖范围，再使用结论", [data["coverage"]["note"]])
    add_verification_details(doc, note.get("verification"))
    frame_hint = ""
    if (data.get("coverage") or {}).get("frameAvailable"):
        frame_hint = "；标注为“画面”的引用来自视频画面中的文字提取，可能存在识别误差，不等同于讲师原话"
    vlm_hint = ""
    if (data.get("coverage") or {}).get("vlmAvailable"):
        vlm_hint = "；标注为“画面解读”的引用来自本地 VLM 的 AI 画面语义解读，可能有误，不等同于讲师原话或确定事实，文字内容以“画面”文字为准"
    para(doc, "说明：本笔记根据课程讲解整理，并附上结合视频知识点的拓展。自动识别可能有少量误差；拓展是额外的学习帮助，不代表讲师原话" + frame_hint + vlm_hint + "。", size=8.5, color=MUTED)


def render_section(doc, data):
    subject = data.get("subject") or {}
    video = data.get("video") or {}
    section = data.get("section") or {}
    doc.add_heading(data.get("title") or section.get("title") or "知识点笔记", level=0)
    course_label = f"《{video.get('title') or '课程'}》"
    if video.get("part"):
        course_label += f" · {video['part']}"
    para(doc, f"{subject.get('name') or '未分类'}  ·  {course_label} 第 {data.get('index', 0) + 1} / {data.get('total', 1)} 个知识点", size=10, color=BLUE)
    add_meta(doc, [("UP 主", video.get("author")), ("时长", video.get("duration")), ("课程日期", video.get("date"))])
    if video.get("url"):
        add_hyperlink(doc.add_paragraph(), video["url"])
    add_verification_line(doc, data.get("verification"))
    para(doc, "这是按视频讲解顺序单独导出的一个知识点；其余内容可在完整课程笔记和学科学习手册中查看。", size=9, color=MUTED, italic=True)
    doc.add_heading(section.get("title") or "知识点", level=1)
    for point in section.get("points") or []:
        add_point(doc, point)
    for extension in section.get("extensions") or []:
        add_extension(doc, extension)
    coverage = data.get("coverage") or {}
    if coverage.get("note"):
        doc.add_heading("资料覆盖", level=2)
        para(doc, coverage["note"], size=9, color=MUTED, italic=True)
    vlm_hint = "；标注为“画面解读”的引用来自本地 VLM 的 AI 画面解读，可能有误，不等同于讲师原话或确定事实" if coverage.get("vlmAvailable") else ""
    para(doc, "说明：正文先概括视频讲解；“补充”和“拓展讲解”是明确标注的延伸，不代表讲师原话；拓展会点明它结合的视频知识点，并按内容选择最自然的讲法" + vlm_hint + "。", size=8.5, color=MUTED)


def render_handbook(doc, data):
    subject = data.get("subject") or {}
    videos = data.get("videos") or []
    doc.add_heading(f"{subject.get('name') or '未命名学科'} · 学习手册", level=0)
    para(doc, f"自动维护的学科知识地图  ·  最近更新 {data.get('generatedAtDisplay') or data.get('generatedAt') or '—'}", size=10, color=BLUE)
    kw = "、".join(subject.get("keywords") or [])
    add_meta(doc, [("已收录", f"{len(videos)} 个分 P"), ("关键词", kw or "—")])
    doc.add_heading("学科知识地图", level=1)
    para(doc, "沿树形结构查看本学科已经整理过的内容；课程按首次收录时间排列。", size=9, color=MUTED)
    tree_rows = []
    for vi, v in enumerate(videos, 1):
        tree_rows.append([f"课程 {vi}", v.get("title", "未命名"), f"{v.get('date') or '—'} · {len(v.get('sections') or [])} 个主题"])
        for si, s in enumerate(v.get("sections") or [], 1):
            tree_rows.append([f"主题 {vi}.{si}", s.get("title", ""), f"{len(s.get('points') or [])} 个要点"])
    if tree_rows:
        table(doc, ["层级", "节点", "摘要"], tree_rows, widths=[2.1, 10.2, 4.2])
    else:
        para(doc, "暂无已完成的课程。", color=MUTED)
    doc.add_heading("课程索引", level=1)
    if videos:
        rows = [[str(i), v.get("date") or "—", v.get("title") or "", v.get("duration") or "—"] for i, v in enumerate(videos, 1)]
        table(doc, ["#", "日期", "课程", "时长"], rows, widths=[1.0, 2.4, 9.8, 2.0])
    for vi, v in enumerate(videos, 1):
        doc.add_page_break()
        doc.add_heading(f"{vi}. {v.get('title') or '未命名课程'}", level=1)
        add_meta(doc, [("UP 主", v.get("author")), ("时长", v.get("duration")), ("BV", v.get("bvid")), ("日期", v.get("date"))])
        if v.get("url"):
            add_hyperlink(doc.add_paragraph(), v["url"])
        add_verification_line(doc, v.get("verification"))
        if v.get("summary"):
            callout(doc, "课程速览", [v["summary"]])
        if v.get("takeaways"):
            for t in v["takeaways"]:
                add_point(doc, {"text": t})
        for s in v.get("sections") or []:
            section_block(doc, s, heading_level=2)
        if v.get("pitfalls"):
            doc.add_heading("易错点与辨析", level=2)
            for item in v["pitfalls"]:
                add_point(doc, item)
        if v.get("audienceInsights"):
            doc.add_heading("观众讨论焦点", level=2)
            for item in v["audienceInsights"]:
                add_point(doc, item)
        if v.get("reviewQuestions"):
            doc.add_heading("复习与自测", level=2)
            for i, qa in enumerate(v["reviewQuestions"], 1):
                p = doc.add_paragraph()
                r = p.add_run(f"{i}. {qa.get('question','')}")
                set_font(r, size=10.3, bold=True)
                p2 = doc.add_paragraph()
                p2.paragraph_format.left_indent = Cm(0.6)
                r2 = p2.add_run("参考要点：" + qa.get("answer", ""))
                set_font(r2, size=9.5, color=MUTED)
        if v.get("coverageNote"):
            para(doc, "覆盖说明：" + v["coverageNote"], size=8.5, color=MUTED, italic=True)


def render_overview(doc, data):
    doc.add_heading("CourseTrace · 课程总览", level=0)
    para(doc, f"自动维护的跨学科知识地图  ·  最近更新 {data.get('generatedAtDisplay') or data.get('generatedAt') or '—'}", size=10, color=BLUE)
    subs = data.get("subjects") or []
    vids = data.get("videos") or []
    callout(doc, "当前进度", [f"已整理 {len(subs)} 个学科、{len(vids)} 个课程分 P。"])
    doc.add_heading("学科地图", level=1)
    if subs:
        rows = [[s.get("name", ""), str(s.get("videoCount", 0)), "、".join((s.get("keywords") or [])[:6]), s.get("docPath", "")] for s in subs]
        table(doc, ["学科", "课程数", "关键词", "学习手册（工作区内）"], rows, widths=[2.6, 1.5, 5.4, 6.6])
    else:
        para(doc, "还没有课程。打开一个 B 站课程，CourseTrace 会在后台开始整理。", color=MUTED)
    doc.add_heading("最近整理的课程", level=1)
    if vids:
        for v in vids[-20:][::-1]:
            p = doc.add_paragraph(style="List Bullet")
            r = p.add_run(f"{v.get('date') or '—'}  ·  {v.get('subject') or '未分类'}  ·  {v.get('title') or '未命名'}")
            set_font(r, size=10)
        doc.add_paragraph()
    para(doc, "每个学科的全部笔记在各学科目录的《学习手册.docx》；每次新视频还会生成独立的《视频知识笔记.docx》，并附到新建的 DSH 学习会话。", size=9, color=MUTED)


def main():
    if len(sys.argv) < 3:
        print("usage: render_docx.py <input.json> <out.docx>", file=sys.stderr)
        return 2
    with open(sys.argv[1], "r", encoding="utf-8") as f:
        data = json.load(f)
    kind = data.get("kind")
    doc = new_document(data.get("title") or "CourseTrace 学习资料")
    if kind == "video":
        render_video(doc, data)
    elif kind == "section":
        render_section(doc, data)
    elif kind == "handbook":
        render_handbook(doc, data)
    elif kind == "overview":
        render_overview(doc, data)
    else:
        print(f"unknown kind: {kind}", file=sys.stderr)
        return 2
    doc.save(sys.argv[2])
    reopened = Document(sys.argv[2])
    if not reopened.paragraphs or not reopened.sections:
        raise RuntimeError("生成的 Word 无法重新打开")
    print("OK", sys.argv[2])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
