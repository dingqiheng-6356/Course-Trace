#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""transcribe.py <snapshot.json> <output.json> [options]

可选的本地语音转写：用 yt-dlp 取该分 P 的公开音频，再由 faster-whisper 在
本机转成带时间戳的讲解文本。音频和模型都在本机，不上传到额外服务；导入
后仍会把转写文本交给用户配置的 DSH 模型来整理笔记。
"""
import argparse
import glob
import json
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LOCAL = ROOT / ".runtime" / "asr"
if LOCAL.is_dir():
    sys.path.insert(0, str(LOCAL))


def log(message):
    print(message, file=sys.stderr, flush=True)


_STREAM_ENABLED = True


def emit_event(payload):
    """向 stdout 写一行 JSON 结构化事件；日志只能走 stderr，不能污染协议。"""
    global _STREAM_ENABLED
    if not _STREAM_ENABLED:
        return
    try:
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
        sys.stdout.flush()
    except (BrokenPipeError, ValueError, OSError):
        # 消费端提前关闭或管道断开时停止继续输出，但不影响最终结果文件写入。
        _STREAM_ENABLED = False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("snapshot")
    ap.add_argument("output")
    ap.add_argument("--model", default="small")
    ap.add_argument("--models-dir", default=str(ROOT / "data" / "models"))
    ap.add_argument("--device", default="cpu")
    ap.add_argument("--compute-type", default="int8")
    ap.add_argument("--threads", type=int, default=min(16, os.cpu_count() or 4))
    ap.add_argument("--language", default="zh")
    args = ap.parse_args()

    tmp = Path(tempfile.mkdtemp(prefix="coursetrace-audio-"))
    result = {"ok": False, "segments": [], "language": args.language, "model": args.model}
    try:
        with open(args.snapshot, "r", encoding="utf-8") as f:
            snap = json.load(f)
        from yt_dlp import YoutubeDL

        opts = {
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "format": "bestaudio/best",
            "outtmpl": str(tmp / "audio.%(ext)s"),
            "restrictfilenames": True,
            # B 站 CDN 的 TLS 握手偶发 EOF/超时。只依赖 yt-dlp 自带的短重试时，
            # 一次抖动就会让整节课退回“仅简介”的初步地图；这里在外层重启整个
            # 音频提取流程，并用退避给网络恢复留出时间。
            "retries": 5,
            "fragment_retries": 5,
            "extractor_retries": 3,
            "socket_timeout": 45,
            "http_headers": {
                "Referer": "https://www.bilibili.com/",
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
            },
        }
        try:
            import imageio_ffmpeg

            opts["ffmpeg_location"] = imageio_ffmpeg.get_ffmpeg_exe()
        except Exception:
            pass
        url = snap.get("url") or ("https://www.bilibili.com/video/" + str(snap.get("bvid")) + "/?p=" + str(snap.get("page") or 1))
        log(f"fetch audio for {url}")
        audio = ""
        last_download_error = None
        for attempt in range(1, 4):
            try:
                log(f"audio fetch attempt {attempt}/3")
                with YoutubeDL(opts) as ydl:
                    ydl.extract_info(url, download=True)
                candidates = [p for p in glob.glob(str(tmp / "audio.*")) if not p.endswith(".part")]
                if not candidates:
                    raise RuntimeError("yt-dlp 没有产出音频文件")
                audio = max(candidates, key=os.path.getsize)
                break
            except Exception as exc:
                last_download_error = exc
                log(f"audio fetch attempt {attempt} failed: {type(exc).__name__}: {exc}")
                for leftover in glob.glob(str(tmp / "audio.*")):
                    try:
                        os.remove(leftover)
                    except OSError:
                        pass
                if attempt < 3:
                    time.sleep(2 * attempt)
        if not audio:
            raise RuntimeError(f"音频下载连续 3 次失败：{last_download_error}")
        log(f"audio ready: {Path(audio).stat().st_size} bytes")
        from faster_whisper import WhisperModel

        os.makedirs(args.models_dir, exist_ok=True)
        log(f"load whisper model {args.model} on {args.device}/{args.compute_type}")
        model = WhisperModel(
            args.model,
            device=args.device,
            compute_type=args.compute_type,
            download_root=args.models_dir,
            cpu_threads=max(1, args.threads),
        )
        segments, info = model.transcribe(
            audio,
            language=args.language or None,
            beam_size=2,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 500},
            condition_on_previous_text=False,
        )
        result["language"] = getattr(info, "language", args.language)
        result["durationSec"] = float(getattr(info, "duration", 0) or 0)
        count = 0
        for seg in segments:
            text = str(seg.text or "").strip()
            if not text:
                continue
            count += 1
            item = {
                "fromMs": max(0, int(float(seg.start) * 1000)),
                "toMs": max(0, int(float(seg.end) * 1000)),
                "text": text,
                "origin": "asr",
            }
            result["segments"].append(item)
            # 每识别出一段立即写出，Node 侧才能边识别边生成增量草稿。
            emit_event({"type": "segment", "index": count, **item})
            if count % 25 == 0:
                log(f"transcribed {count} segments")
        result["ok"] = bool(result["segments"])
        if not result["ok"]:
            result["error"] = "本地转写没有产出讲解文本"
            result["code"] = "empty_transcript"
        log(f"transcription done: {count} segments")
    except Exception as exc:
        result["error"] = f"{type(exc).__name__}: {exc}"
        if not result.get("code"):
            result["code"] = "transcription_failed"
        log("transcription failed: " + result["error"])
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
        try:
            with open(args.output, "w", encoding="utf-8") as f:
                json.dump(result, f, ensure_ascii=False)
        except Exception:
            pass
        if result.get("ok"):
            emit_event({
                "type": "done",
                "ok": True,
                "segments": len(result.get("segments") or []),
                "language": result.get("language"),
                "durationSec": result.get("durationSec"),
                "model": result.get("model"),
            })
        else:
            emit_event({
                "type": "error",
                "ok": False,
                "error": str(result.get("error") or "本地语音转写失败"),
                "code": str(result.get("code") or "transcription_failed"),
            })
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
