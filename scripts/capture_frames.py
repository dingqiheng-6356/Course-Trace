#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""capture_frames.py <snapshot.json> <output.json> [options]

本地视频画面取证：用 yt-dlp 下载当前分 P 的低分辨率画面，用 ffmpeg 按画面变化
采样并去重，再用本机可用的 OCR（RapidOCR 或 Windows 内置 OCR）提取 PPT、板书、
公式和代码文字。只把文字结果写入 output.json，临时视频和截图在结束时删除；
画面本身不会上传到任何服务。
"""
import argparse
import difflib
import glob
import importlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

try:
    import numpy as _np
except Exception:  # 没装 numpy 时用纯 Python 计算帧差
    _np = None


def log(message):
    print(message, file=sys.stderr, flush=True)


def runtime_dirs():
    dirs = []
    raw = os.environ.get("COURSETRACE_RUNTIME_DIRS", "")
    for item in raw.split(os.pathsep):
        item = item.strip()
        if item:
            dirs.append(Path(item))
    for fallback in (ROOT / ".runtime" / "vision", ROOT / ".runtime" / "asr"):
        if fallback not in dirs:
            dirs.append(fallback)
    seen = []
    for d in dirs:
        s = str(d)
        if s not in seen:
            seen.append(s)
            if d.is_dir() and s not in sys.path:
                sys.path.insert(0, s)
    return [Path(x) for x in seen]


def run_command(cmd, timeout=120, check=False):
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    proc = subprocess.run(
        [str(x) for x in cmd],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=timeout,
        creationflags=flags,
    )
    stdout = proc.stdout.decode("utf-8", "replace")
    stderr = proc.stderr.decode("utf-8", "replace")
    if check and proc.returncode != 0:
        raise RuntimeError((stderr or stdout or f"command failed ({proc.returncode})")[:400])
    return proc.returncode, stdout, stderr


def find_ffmpeg():
    try:
        import imageio_ffmpeg
        exe = imageio_ffmpeg.get_ffmpeg_exe()
        if exe and Path(exe).exists():
            return str(exe)
    except Exception:
        pass
    for base in runtime_dirs():
        binaries = base / "imageio_ffmpeg" / "binaries"
        if binaries.is_dir():
            found = sorted(binaries.glob("ffmpeg*.exe"))
            if found:
                return str(found[0])
            found = sorted(binaries.glob("ffmpeg*"))
            if found:
                return str(found[0])
    return shutil.which("ffmpeg")


def detect_ocr():
    """返回可用的本地 OCR 引擎描述；没有可靠 OCR 时返回 (None, reason)。"""
    try:
        importlib.import_module("rapidocr_onnxruntime")
        return {"engine": "rapidocr"}, ""
    except Exception:
        pass
    powershell = shutil.which("powershell.exe") or shutil.which("powershell")
    if not powershell:
        return None, "no_local_ocr"
    script = Path(__file__).with_name("ocr_windows.ps1")
    if not script.exists():
        return None, "ocr_script_missing"
    tmp = Path(tempfile.mkdtemp(prefix="coursetrace-ocr-check-"))
    try:
        out = tmp / "check.json"
        base_cmd = [powershell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script)]
        code, stdout, stderr = run_command(base_cmd + ["-Check", "-Out", str(out)], timeout=30)
        if not out.exists():
            return None, (stderr or stdout or "windows_ocr_unavailable")[:200]
        data = json.loads(out.read_text(encoding="utf-8"))
        if data.get("ok") and data.get("available"):
            return {"engine": "windows-ocr", "language": data.get("language") or "", "base_cmd": base_cmd}, ""
        return None, data.get("reason") or "windows_ocr_unavailable"
    except Exception as exc:
        return None, f"ocr_probe_failed: {type(exc).__name__}: {exc}"
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


class UnavailableError(RuntimeError):
    pass


class SkippedError(RuntimeError):
    pass


def download_video(snapshot, workdir, max_minutes):
    duration = float(snapshot.get("durationSec") or 0)
    if duration and duration > max_minutes * 60:
        raise SkippedError(f"视频时长超过画面采集上限（{int(max_minutes)} 分钟）")
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        raise UnavailableError("缺少 ffmpeg（可运行 scripts/setup_vision.ps1 安装）")
    try:
        from yt_dlp import YoutubeDL
    except Exception:
        raise UnavailableError("缺少 yt-dlp（可运行 scripts/setup_vision.ps1 安装）")
    url = snapshot.get("url") or (
        "https://www.bilibili.com/video/" + str(snapshot.get("bvid")) + "/?p=" + str(snapshot.get("page") or 1)
    )
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        # 画面文字识别不需要高分辨率，也不需要音频；选最低可用的视频流以控制流量。
        "format": "bestvideo[height<=480][ext=mp4]/bestvideo[height<=480]/best[height<=480][ext=mp4]/best[height<=480]/worst[ext=mp4]/worst",
        "outtmpl": str(Path(workdir) / "video.%(ext)s"),
        "restrictfilenames": True,
        "retries": 4,
        "fragment_retries": 4,
        "extractor_retries": 3,
        "socket_timeout": 45,
        "concurrent_fragment_downloads": 4,
        "ffmpeg_location": ffmpeg,
        "http_headers": {
            "Referer": "https://www.bilibili.com/",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
        },
    }
    last_error = None
    for attempt in range(1, 4):
        try:
            log(f"video fetch attempt {attempt}/3")
            with YoutubeDL(opts) as ydl:
                ydl.extract_info(url, download=True)
            candidates = [p for p in glob.glob(str(Path(workdir) / "video.*")) if not p.endswith(".part")]
            if not candidates:
                raise RuntimeError("yt-dlp 没有产出视频文件")
            return max(candidates, key=os.path.getsize)
        except Exception as exc:
            last_error = exc
            log(f"video fetch attempt {attempt} failed: {type(exc).__name__}: {exc}")
            for leftover in glob.glob(str(Path(workdir) / "video.*")):
                try:
                    os.remove(leftover)
                except OSError:
                    pass
            if attempt < 3:
                time.sleep(2 * attempt)
    raise RuntimeError(f"视频下载连续 3 次失败：{last_error}")


def probe_duration_ms(ffmpeg, video_path, fallback_ms=0):
    try:
        _, _, stderr = run_command([ffmpeg, "-hide_banner", "-i", video_path], timeout=30)
        match = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", stderr or "")
        if match:
            hours, minutes, seconds = int(match.group(1)), int(match.group(2)), float(match.group(3))
            total = int(round((hours * 3600 + minutes * 60 + seconds) * 1000))
            if total > 0:
                return total
    except Exception:
        pass
    return max(0, int(fallback_ms or 0))


FRAME_WIDTH = 96
FRAME_HEIGHT = 54
FRAME_BYTES = FRAME_WIDTH * FRAME_HEIGHT


class FrameSelector:
    """比较相邻画面的分块亮度，只在画面内容真正变化时保留候选帧。

    96x54 灰度画面切成 16x9 个 6x6 区块；只有足够比例的区块亮度变化超过阈值，
    且距上一个保留帧超过最小间隔时，才把该时间点记为候选。这样静态幻灯片不会
    反复出现，而正文文字变化（整页大部分仍是白底）也能被检测到。
    """

    def __init__(self, change_threshold=0.03, min_gap_sec=2.0, max_candidates=3000,
                 width=FRAME_WIDTH, height=FRAME_HEIGHT, block_threshold=12.0):
        self.change_threshold = float(change_threshold)
        self.min_gap_sec = float(min_gap_sec)
        self.max_candidates = int(max_candidates)
        self.width = int(width)
        self.height = int(height)
        self.block_threshold = float(block_threshold)
        self.frame_size = self.width * self.height
        self.candidates = []
        self.last_kept_blocks = None
        self.last_kept_time = None

    def _blocks(self, buf):
        if _np is not None:
            arr = _np.frombuffer(buf, dtype=_np.uint8).reshape(self.height, self.width).astype(_np.float32)
            return arr.reshape(9, self.height // 9, 16, self.width // 16).mean(axis=(1, 3))
        out = []
        rows, cols = 9, 16
        for r in range(rows):
            y0 = r * self.height // rows
            y1 = (r + 1) * self.height // rows
            for c in range(cols):
                x0 = c * self.width // cols
                x1 = (c + 1) * self.width // cols
                total = 0
                count = 0
                for y in range(y0, y1):
                    row = buf[y * self.width + x0:y * self.width + x1]
                    total += sum(row)
                    count += len(row)
                out.append(total / max(1, count))
        return out

    def _compare(self, a, b):
        if _np is not None:
            diff = _np.abs(a - b)
            changed = int((diff >= self.block_threshold).sum())
            max_diff = float(diff.max()) if diff.size else 0.0
            return changed, max_diff
        changed = 0
        max_diff = 0.0
        for x, y in zip(a, b):
            d = abs(x - y)
            if d >= self.block_threshold:
                changed += 1
            if d > max_diff:
                max_diff = d
        return changed, max_diff

    def offer(self, time_sec, gray):
        if not gray or len(gray) != self.frame_size:
            return False
        if len(self.candidates) >= self.max_candidates:
            return False
        t = float(time_sec)
        blocks = self._blocks(gray)
        if self.last_kept_blocks is None:
            self.candidates.append({"timeSec": t, "score": 1.0, "changedBlocks": 144})
            self.last_kept_blocks = blocks
            self.last_kept_time = t
            return True
        changed, max_diff = self._compare(self.last_kept_blocks, blocks)
        ratio = changed / 144.0
        if ratio < self.change_threshold:
            return False
        if self.last_kept_time is not None and (t - self.last_kept_time) < self.min_gap_sec:
            return False
        self.candidates.append({"timeSec": t, "score": round(ratio + max_diff / 2550.0, 4), "changedBlocks": changed})
        self.last_kept_blocks = blocks
        self.last_kept_time = t
        return True


def select_ocr_pool(candidates, limit):
    """在候选帧中挑选真正要 OCR 的帧：强变化帧 + 全时间轴均匀覆盖。"""
    items = list(candidates or [])
    limit = int(limit or 0)
    if limit <= 0 or len(items) <= limit:
        return items
    top_n = max(1, limit // 2)
    ranked = sorted(range(len(items)), key=lambda i: (-float(items[i].get("score") or 0), i))
    chosen = set(ranked[:top_n])
    rest = [i for i in range(len(items)) if i not in chosen]
    need = limit - len(chosen)
    if need > 0 and rest:
        if need >= len(rest):
            chosen.update(rest)
        else:
            for k in range(need):
                pos = int(round(k * (len(rest) - 1) / (need - 1))) if need > 1 else 0
                chosen.add(rest[pos])
    if len(chosen) < limit:
        for i in range(len(items)):
            if i not in chosen:
                chosen.add(i)
                if len(chosen) >= limit:
                    break
    return [items[i] for i in sorted(chosen)]


def thin_items(items, limit):
    items = list(items or [])
    limit = int(limit or 0)
    if limit <= 0 or len(items) <= limit:
        return items
    if limit == 1:
        return [items[0]]
    indices = sorted(set(int(round(i * (len(items) - 1) / (limit - 1))) for i in range(limit)))
    return [items[i] for i in indices]


CJK = r"\u3400-\u4dbf\u4e00-\u9fff"
CJK_PUNCT = r"，。；：？！、（）《》“”‘’【】…—"


def normalize_ocr_text(raw):
    text = str(raw or "").replace("\r\n", "\n").replace("\r", "\n")
    lines = []
    for line in text.split("\n"):
        line = re.sub(r"[ \t\u3000]+", " ", line).strip()
        if not line:
            continue
        line = re.sub(rf"(?<=[{CJK}])\s+(?=[{CJK}{CJK_PUNCT}])", "", line)
        line = re.sub(rf"(?<=[{CJK_PUNCT}])\s+(?=[{CJK}])", "", line)
        line = re.sub(rf"(?<=[{CJK}{CJK_PUNCT}])\s+", "", line)
        line = re.sub(rf"\s+(?=[{CJK_PUNCT}])", "", line)
        if line:
            lines.append(line)
    return "\n".join(lines)[:2000].strip()


def text_key(text):
    return re.sub(r"[\s\W_]+", "", str(text or "").lower())


def text_similarity(a, b):
    ka = text_key(a)
    kb = text_key(b)
    if not ka or not kb:
        return 0.0
    if ka == kb:
        return 1.0
    return difflib.SequenceMatcher(None, ka, kb).ratio()


def merge_ocr_frames(items, duration_ms=0, engine="ocr", tail_ms=10000, similarity=0.9):
    """把连续相同（或近似）的 OCR 文字合并成一条带起止时间的画面证据。"""
    items = sorted(items or [], key=lambda x: float(x.get("timeSec") or 0))
    merged = []
    active = None
    for index, item in enumerate(items):
        t_ms = max(0, int(round(float(item.get("timeSec") or 0) * 1000)))
        text = normalize_ocr_text(item.get("text"))
        if index + 1 < len(items):
            end_ms = max(t_ms + 1, int(round(float(items[index + 1].get("timeSec") or 0) * 1000)))
        else:
            if duration_ms and duration_ms > t_ms:
                end_ms = max(t_ms + 500, min(int(duration_ms), t_ms + int(tail_ms)))
            else:
                end_ms = t_ms + int(tail_ms)
        if not text:
            if active:
                merged.append(active)
                active = None
            continue
        if active and text_similarity(active["text"], text) >= similarity:
            if len(text_key(text)) > len(text_key(active["text"])):
                active["text"] = text[:1200]
            active["toMs"] = max(active["toMs"], end_ms)
            active["frames"] += 1
        else:
            if active:
                merged.append(active)
            active = {
                "timeMs": t_ms,
                "toMs": max(t_ms + 500, end_ms),
                "text": text[:1200],
                "engine": engine,
                "frames": 1,
            }
    if active:
        merged.append(active)
    for item in merged:
        item["text"] = normalize_ocr_text(item["text"])[:1200]
    return [item for item in merged if item["text"]]


def sample_video(ffmpeg, video_path, selector):
    cmd = [
        ffmpeg, "-v", "error", "-i", video_path,
        "-vf", f"fps=1,scale={selector.width}:{selector.height},format=gray",
        "-f", "rawvideo", "-",
    ]
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=flags)
    count = 0
    try:
        while True:
            buf = proc.stdout.read(selector.frame_size)
            if not buf or len(buf) < selector.frame_size:
                break
            selector.offer(0.0 if count == 0 else count + 0.5, buf)
            count += 1
    finally:
        try:
            proc.stdout.close()
        except Exception:
            pass
        try:
            stderr = proc.stderr.read().decode("utf-8", "replace")
        except Exception:
            stderr = ""
        try:
            proc.stderr.close()
        except Exception:
            pass
        try:
            proc.wait(timeout=60)
        except Exception:
            proc.kill()
    if count == 0:
        raise RuntimeError("ffmpeg 没有解码出任何画面：" + stderr.strip()[:200])
    return count


def extract_pngs(ffmpeg, video_path, candidates, out_dir):
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    extracted = []
    for index, candidate in enumerate(candidates):
        t = float(candidate.get("timeSec") or 0)
        out = out_dir / f"frame_{index:03d}_{int(round(t))}s.png"
        cmd = [
            ffmpeg, "-v", "error", "-y", "-ss", f"{t:.3f}", "-i", video_path,
            "-frames:v", "1", "-vf", "scale=1280:-2:flags=lanczos", str(out),
        ]
        try:
            code, _, stderr = run_command(cmd, timeout=45)
        except Exception as exc:
            log(f"extract frame {t:.1f}s failed: {exc}")
            continue
        if code == 0 and out.exists() and out.stat().st_size > 0:
            extracted.append((out, t))
        else:
            log(f"extract frame {t:.1f}s produced no image: {stderr.strip()[:160]}")
    return extracted


def ocr_with_rapidocr(png_paths):
    from rapidocr_onnxruntime import RapidOCR
    engine = RapidOCR()
    texts = {}
    for path in png_paths:
        try:
            result, _ = engine(str(path))
            lines = []
            for item in result or []:
                if isinstance(item, (list, tuple)) and len(item) >= 2:
                    text = str(item[1] or "").strip()
                    score = float(item[2]) if len(item) > 2 and item[2] is not None else 1.0
                    if text and score >= 0.3:
                        lines.append(text)
            texts[path.name] = "\n".join(lines)
        except Exception as exc:
            log(f"rapidocr failed on {path.name}: {type(exc).__name__}: {exc}")
            texts[path.name] = ""
    return texts


def ocr_with_windows(ocr_info, png_paths, workdir):
    out = Path(workdir) / "ocr-windows.json"
    cmd = list(ocr_info["base_cmd"]) + ["-InputDir", str(Path(png_paths[0]).parent), "-Out", str(out)]
    code, stdout, stderr = run_command(cmd, timeout=240)
    if not out.exists():
        raise RuntimeError((stderr or stdout or "Windows OCR 没有返回结果")[:300])
    data = json.loads(out.read_text(encoding="utf-8"))
    if not data.get("ok"):
        raise RuntimeError(data.get("error") or "Windows OCR 失败")
    results = data.get("results") or []
    if isinstance(results, dict):
        results = [results]
    texts = {}
    for entry in results:
        name = entry.get("file")
        if not name:
            continue
        texts[name] = entry.get("text") or "" if entry.get("ok") else ""
    return texts


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("snapshot")
    ap.add_argument("output")
    ap.add_argument("--max-frames", type=int, default=24)
    ap.add_argument("--max-minutes", type=float, default=90)
    ap.add_argument("--scene-threshold", type=float, default=0.03)
    ap.add_argument("--min-gap", type=float, default=2.0)
    ap.add_argument("--video", default="")
    args = ap.parse_args()

    result = {"ok": False, "status": "failed", "engine": "none", "frames": [], "reason": "", "error": "", "stats": {}}
    work = None
    code = 1
    try:
        snapshot = json.loads(Path(args.snapshot).read_text(encoding="utf-8"))
        ocr_info, ocr_reason = detect_ocr()
        if not ocr_info:
            result.update(ok=True, status="unavailable", reason=ocr_reason or "no_local_ocr")
            code = 0
            return code
        result["engine"] = ocr_info["engine"]
        duration_sec = float(snapshot.get("durationSec") or 0)
        video_path = args.video.strip()
        if not video_path:
            if duration_sec and duration_sec > args.max_minutes * 60:
                raise SkippedError(f"视频时长超过画面采集上限（{int(args.max_minutes)} 分钟）")
            ffmpeg = find_ffmpeg()
            if not ffmpeg:
                raise UnavailableError("缺少 ffmpeg（可运行 scripts/setup_vision.ps1 安装）")
            try:
                importlib.import_module("yt_dlp")
            except Exception:
                raise UnavailableError("缺少 yt-dlp（可运行 scripts/setup_vision.ps1 安装）")
        else:
            if not Path(video_path).exists():
                raise RuntimeError(f"找不到本地视频：{video_path}")
            ffmpeg = find_ffmpeg()
            if not ffmpeg:
                raise UnavailableError("缺少 ffmpeg（可运行 scripts/setup_vision.ps1 安装）")

        work = Path(tempfile.mkdtemp(prefix="coursetrace-vision-"))
        if not video_path:
            log("downloading low-resolution video for local frame OCR")
            video_path = download_video(snapshot, work, args.max_minutes)
            log(f"video ready: {Path(video_path).stat().st_size // 1024} KB")
        duration_ms = probe_duration_ms(ffmpeg, video_path, int(duration_sec * 1000))
        if not args.video and duration_ms and duration_ms > args.max_minutes * 60 * 1000:
            raise SkippedError(f"视频时长超过画面采集上限（{int(args.max_minutes)} 分钟）")
        selector = FrameSelector(change_threshold=args.scene_threshold, min_gap_sec=args.min_gap)
        sampled_frames = sample_video(ffmpeg, video_path, selector)
        candidates = selector.candidates
        stats = {
            "durationMs": duration_ms,
            "sampledFrames": sampled_frames,
            "candidateFrames": len(candidates),
            "maxFrames": args.max_frames,
            "engine": ocr_info["engine"],
        }
        if not candidates:
            raise RuntimeError("没有从视频中识别出可用于 OCR 的画面")
        ocr_pool = select_ocr_pool(candidates, max(int(args.max_frames) * 3, 24))
        stats["ocrPoolFrames"] = len(ocr_pool)
        frames_dir = work / "frames"
        extracted = extract_pngs(ffmpeg, video_path, ocr_pool, frames_dir)
        if not extracted:
            raise RuntimeError("未能从视频中提取画面帧")
        png_paths = [item[0] for item in extracted]
        if ocr_info["engine"] == "rapidocr":
            ocr_texts = ocr_with_rapidocr(png_paths)
        else:
            ocr_texts = ocr_with_windows(ocr_info, png_paths, work)
        items = [{"timeSec": t, "text": ocr_texts.get(path.name, "")} for path, t in extracted]
        ocr_text_frames = sum(1 for item in items if normalize_ocr_text(item["text"]))
        merged = merge_ocr_frames(items, duration_ms=duration_ms, engine=ocr_info["engine"])
        frames = thin_items(merged, args.max_frames)
        final_frames = [
            {
                "timeMs": int(f["timeMs"]),
                "toMs": int(f["toMs"]),
                "text": f["text"],
                "engine": f.get("engine") or ocr_info["engine"],
            }
            for f in frames
            if f.get("text")
        ]
        stats.update({
            "extractedFrames": len(extracted),
            "ocrTextFrames": ocr_text_frames,
            "mergedFrames": len(merged),
            "frameItems": len(final_frames),
        })
        if final_frames:
            result.update(ok=True, status="ok", frames=final_frames, stats=stats, reason="")
        else:
            result.update(ok=True, status="no_text", frames=[], stats=stats, reason="画面中没有识别到可用文字")
        code = 0
        return code
    except UnavailableError as exc:
        result.update(ok=True, status="unavailable", reason=str(exc))
        code = 0
        return code
    except SkippedError as exc:
        result.update(ok=True, status="skipped", reason=str(exc))
        code = 0
        return code
    except Exception as exc:
        detail = f"{type(exc).__name__}: {exc}"
        log("frame capture failed: " + detail)
        result.update(ok=False, status="failed", error=detail[:500], reason=detail[:300])
        code = 1
        return code
    finally:
        if work is not None:
            shutil.rmtree(work, ignore_errors=True)
        try:
            Path(args.output).parent.mkdir(parents=True, exist_ok=True)
            Path(args.output).write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
        except Exception:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
