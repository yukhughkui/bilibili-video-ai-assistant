#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
速度模式对比基准。

用同一段音频分别跑：
  1. 普通模式：WhisperModel.transcribe，beam_size（默认 5）
  2. 速度模式：BatchedInferencePipeline.transcribe，beam_size=1，batch_size（默认 4）

输出：模型加载耗时、两种模式的转写耗时、实时倍率、相对字错率（CER）与样本文本。
质量参考优先级：--reference 文本文件 > 普通模式结果（速度模式相对普通模式）。

用法：
  python benchmark.py --audio path\to\audio.wav
  python benchmark.py --video path\to\video.mp4 --out result.json
"""

import argparse
import gc
import json
import os
import re
import subprocess
import sys
import tempfile
import time

import server

TIMESTAMP_RE = re.compile(r"^\[\d+:\d+(?::\d+)?\]\s*", re.M)
PUNCT_RE = re.compile(r"[\s，。！？、；：,.!?;:\"'“”‘’（）()\[\]【】《》<>—…·~～]+")


def normalize_text(text):
    value = TIMESTAMP_RE.sub("", text or "")
    return PUNCT_RE.sub("", value).lower()


def character_error_rate(reference, hypothesis):
    if not reference:
        return None
    try:
        from rapidfuzz.distance import Levenshtein
        distance = Levenshtein.distance(reference, hypothesis)
    except Exception:
        # 没装 rapidfuzz 时退化为前 4000 字的相似度估算
        import difflib
        head = reference[:4000]
        matcher = difflib.SequenceMatcher(None, head, hypothesis[:4000], autojunk=False)
        matched = sum(block.size for block in matcher.get_matching_blocks())
        distance = max(0, len(head) - matched)
    return round(distance / max(1, len(reference)) * 100, 2)


def probe_duration(path):
    try:
        output = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration",
             "-of", "default=nw=1:nk=1", path],
            capture_output=True, text=True, timeout=60
        )
        return float(output.stdout.strip())
    except Exception:
        return 0.0


def make_progress(label):
    state = {"step": 0}

    def callback(value):
        percent = int(max(0.0, min(1.0, float(value))) * 100)
        if percent >= state["step"] + 5:
            state["step"] = percent - (percent % 5)
            sys.stderr.write("    %s %d%%\n" % (label, state["step"]))
            sys.stderr.flush()

    return callback


def run_mode(wav_path, model, speed_mode, beam, batch, label):
    server.CONFIG["speed_mode"] = speed_mode
    server.CONFIG["beam_size"] = beam
    server.CONFIG["speed_beam_size"] = beam
    server.CONFIG["batch_size"] = batch
    started = time.time()
    text, meta = server.transcribe_wav(wav_path, make_progress(label), model)
    elapsed = time.time() - started
    return {
        "elapsed": round(elapsed, 2),
        "text": text,
        "meta": meta,
        "chars": len(normalize_text(text)),
    }


def warmup(wav_path, model, workdir):
    clip = os.path.join(workdir, "warmup.wav")
    result = subprocess.run(
        [server.FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
         "-i", wav_path, "-t", "30", "-vn", "-ac", "1", "-ar", "16000",
         "-c:a", "pcm_s16le", clip],
        capture_output=True, text=True
    )
    if result.returncode != 0 or not os.path.isfile(clip):
        sys.stderr.write("预热片段生成失败，跳过预热：%s\n" % (result.stderr or "")[:200])
        return
    sys.stderr.write("预热：普通模式 30 秒…\n")
    run_mode(clip, model, False, 1, 4, "warm-normal")
    sys.stderr.write("预热：速度模式 30 秒…\n")
    run_mode(clip, model, True, 1, 4, "warm-speed")
    gc.collect()


def main():
    parser = argparse.ArgumentParser(description="Whisper 速度模式对比基准")
    parser.add_argument("--audio", help="已转成 wav 的音频（16k 单声道最佳）")
    parser.add_argument("--video", help="视频或音频文件，脚本会先抽取音轨")
    parser.add_argument("--reference", help="可选：人工校对文本，用于计算绝对字错率")
    parser.add_argument("--normal-beam", type=int, default=5)
    parser.add_argument("--speed-beam", type=int, default=1)
    parser.add_argument("--batch", type=int, default=4)
    parser.add_argument("--out", default="benchmark-result.json")
    parser.add_argument("--temp-dir", help="基准临时目录，默认使用服务配置里的 temp_dir")
    parser.add_argument("--skip-warmup", action="store_true")
    args = parser.parse_args()

    if not args.audio and not args.video:
        parser.error("需要 --audio 或 --video")

    server.CONFIG = server.load_config()
    server.CONFIG["language"] = server.CONFIG.get("language") or "zh"
    if args.temp_dir:
        server.CONFIG["temp_dir"] = os.path.abspath(args.temp_dir)
    os.makedirs(server.CONFIG["temp_dir"], exist_ok=True)

    workdir = tempfile.mkdtemp(prefix="vsa-bench-", dir=server.CONFIG["temp_dir"])
    wav_path = args.audio
    try:
        if args.video and not wav_path:
            wav_path = os.path.join(workdir, "bench.wav")
            sys.stderr.write("抽取音轨：%s\n" % args.video)
            server.extract_audio(os.path.abspath(args.video), "", wav_path)
        if not os.path.isfile(wav_path):
            raise SystemExit("音频文件不存在：%s" % wav_path)

        audio_duration = probe_duration(wav_path)
        sys.stderr.write("音频时长：%.1f 秒（%.1f 分钟）\n" % (audio_duration, audio_duration / 60))

        sys.stderr.write("加载模型…\n")
        load_started = time.time()
        already_loaded = server.model_is_loaded()
        model = server.get_model()
        model_load = 0.0 if already_loaded else round(time.time() - load_started, 2)
        sys.stderr.write("模型加载完成：%.1f 秒\n" % model_load)

        if not args.skip_warmup:
            warmup(wav_path, model, workdir)

        # 普通模式先跑：即使有热降频，也不会让速度模式显得更快
        sys.stderr.write("普通模式（beam=%d）转写中…\n" % args.normal_beam)
        normal = run_mode(wav_path, model, False, args.normal_beam, 0, "normal")
        sys.stderr.write("普通模式完成：%.1f 秒\n" % normal["elapsed"])

        sys.stderr.write("速度模式（batch=%d, beam=%d）转写中…\n" % (args.batch, args.speed_beam))
        speed = run_mode(wav_path, model, True, args.speed_beam, args.batch, "speed")
        sys.stderr.write("速度模式完成：%.1f 秒\n" % speed["elapsed"])

        reference_text = None
        if args.reference and os.path.isfile(args.reference):
            with open(args.reference, "r", encoding="utf-8-sig") as handle:
                reference_text = normalize_text(handle.read())

        normal_norm = normalize_text(normal["text"])
        speed_norm = normalize_text(speed["text"])

        quality = {}
        if reference_text:
            quality["normal_vs_reference"] = character_error_rate(reference_text, normal_norm)
            quality["speed_vs_reference"] = character_error_rate(reference_text, speed_norm)
        quality["speed_vs_normal"] = character_error_rate(normal_norm, speed_norm)
        quality["normal_vs_speed"] = character_error_rate(speed_norm, normal_norm)

        result = {
            "version": server.VERSION,
            "generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
            "audio": os.path.abspath(wav_path),
            "audio_duration_seconds": round(audio_duration, 1),
            "model": server.CONFIG.get("model_name"),
            "device": server.public_config().get("device"),
            "compute_type": server.public_config().get("compute_type"),
            "model_load_seconds": model_load,
            "normal": {
                "beam_size": normal["meta"].get("beam_size"),
                "batch_size": normal["meta"].get("batch_size"),
                "elapsed_seconds": normal["elapsed"],
                "realtime_factor": round(audio_duration / normal["elapsed"], 2) if normal["elapsed"] else None,
                "chars": normal["chars"],
                "fallback": normal["meta"].get("fallback") or "",
                "sample": normal["text"][:500],
            },
            "speed": {
                "beam_size": speed["meta"].get("beam_size"),
                "batch_size": speed["meta"].get("batch_size"),
                "enabled": speed["meta"].get("speed_mode"),
                "elapsed_seconds": speed["elapsed"],
                "realtime_factor": round(audio_duration / speed["elapsed"], 2) if speed["elapsed"] else None,
                "chars": speed["chars"],
                "fallback": speed["meta"].get("fallback") or "",
                "sample": speed["text"][:500],
            },
            "speedup": round(normal["elapsed"] / speed["elapsed"], 2) if speed["elapsed"] else None,
            "quality_cer_percent": quality,
            "transcript_text": {
                "normal": normal["text"],
                "speed": speed["text"],
            },
        }

        out_path = args.out
        if not os.path.isabs(out_path):
            out_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), out_path)
        with open(out_path, "w", encoding="utf-8") as handle:
            json.dump(result, handle, ensure_ascii=False, indent=2)

        sys.stderr.write("\n==== 结果 ====\n")
        sys.stderr.write("普通模式：%.1f 秒（%.2fx 实时），%d 字\n"
                         % (normal["elapsed"], result["normal"]["realtime_factor"], normal["chars"]))
        sys.stderr.write("速度模式：%.1f 秒（%.2fx 实时），%d 字\n"
                         % (speed["elapsed"], result["speed"]["realtime_factor"], speed["chars"]))
        sys.stderr.write("加速比：%.2fx\n" % (result["speedup"] or 0))
        sys.stderr.write("字错率：%s\n" % json.dumps(quality, ensure_ascii=False))
        if speed["meta"].get("fallback"):
            sys.stderr.write("降级说明：%s\n" % speed["meta"]["fallback"])
        sys.stderr.write("结果已写入：%s\n" % out_path)
        return 0
    finally:
        # 基准音频是临时文件，结束后删除
        try:
            if args.video and wav_path and wav_path.startswith(workdir):
                pass
        finally:
            import shutil
            shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
        sys.stderr.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
    except Exception:
        pass
    sys.exit(main())
