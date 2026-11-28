#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
本地 Whisper 转写服务（供视频 AI 助手扩展调用，支持 B 站与 YouTube）。

设计原则：
- 只监听 127.0.0.1，模型与运行时放在 WHISPER_HOME（默认 whisper-service/runtime）；
- 每个任务使用独立临时目录，任务结束后立即删除音频与中间文件；
- 只把最终文本返回给扩展，服务端不保留转写结果；
- 空闲一段时间后自动卸载模型，释放显存。

接口：
  GET  /health          服务与模型信息
  POST /jobs            { audio_url | page_url, referer, title } -> { job_id }
  GET  /jobs/<job_id>   任务状态与最终文本
  POST /shutdown        仅本机/扩展来源，停止服务；有任务时返回 409
"""

import argparse
import gc
import ipaddress
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

VERSION = "1.4.0"

HOME = os.environ.get("WHISPER_HOME") or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "runtime"
)
CONFIG_PATH = os.path.join(HOME, "config.json")

DEFAULT_CONFIG = {
    "model_name": "faster-whisper-large-v3-turbo",
    "model_path": os.path.join(HOME, "models", "faster-whisper-large-v3-turbo"),
    "device": "cuda",              # cuda / cpu / auto
    "compute_type": "float16",     # cuda 下 float16，cpu 下自动改为 int8
    "temp_dir": os.path.join(HOME, "tmp"),
    "port": 8765,
    "language": "zh",              # zh / auto
    "beam_size": 5,                # 普通模式
    "speed_mode": True,            # 速度模式：批处理推理 + speed_beam_size
    "speed_beam_size": 1,
    "batch_size": 4,               # 8GB 显存建议 4，显存不足会自动降到 2/1
    "keep_alive_minutes": 15,      # 模型保活分钟数，0 表示不自动卸载
    "idle_exit_minutes": 12,       # 无任务时进程自动退出；0 表示不退出
    "idle_unload_seconds": 900,
}

FFMPEG = os.environ.get("WHISPER_FFMPEG") or "ffmpeg"
YTDLP = os.environ.get("WHISPER_YTDLP") or "yt-dlp"
ALLOW_PRIVATE_AUDIO = os.environ.get("WHISPER_ALLOW_PRIVATE") == "1"
JOB_RETENTION_SECONDS = 30 * 60

CONFIG = {}
JOBS = {}
JOBS_LOCK = threading.Lock()
QUEUE = queue.Queue()

_model = None
_model_meta = {}
_model_lock = threading.Lock()
_last_used = 0.0

_pipeline = None
_pipeline_lock = threading.Lock()

_recent_stats = []
STATS_LOCK = threading.Lock()
RECENT_STATS_LIMIT = 20

ACTIVE_LOCK = threading.Lock()
_active_jobs = 0
_last_activity = time.time()
_exiting = False
_http_server = None


def log(message):
    sys.stdout.write("[%s] %s\n" % (time.strftime("%H:%M:%S"), message))
    sys.stdout.flush()


def load_config():
    cfg = dict(DEFAULT_CONFIG)
    if os.path.isfile(CONFIG_PATH):
        try:
            with open(CONFIG_PATH, "r", encoding="utf-8-sig") as handle:
                cfg.update(json.load(handle))
        except Exception as exc:
            log("读取配置失败，使用默认配置：%s" % exc)

    overrides = {
        "model_path": os.environ.get("WHISPER_MODEL_PATH"),
        "device": os.environ.get("WHISPER_DEVICE"),
        "compute_type": os.environ.get("WHISPER_COMPUTE_TYPE"),
        "temp_dir": os.environ.get("WHISPER_TEMP_DIR"),
        "port": os.environ.get("WHISPER_PORT"),
        "language": os.environ.get("WHISPER_LANGUAGE"),
    }
    for key, value in overrides.items():
        if value:
            cfg[key] = value

    cfg["port"] = int(cfg["port"])
    if not os.path.isabs(cfg["model_path"]):
        cfg["model_path"] = os.path.join(HOME, cfg["model_path"])
    if not os.path.isabs(cfg["temp_dir"]):
        cfg["temp_dir"] = os.path.join(HOME, cfg["temp_dir"])
    os.makedirs(cfg["temp_dir"], exist_ok=True)

    cfg["speed_mode"] = as_bool(cfg.get("speed_mode"), True)
    cfg["beam_size"] = clamp_int(cfg.get("beam_size"), 1, 5, 5)
    cfg["speed_beam_size"] = clamp_int(cfg.get("speed_beam_size"), 1, 5, 1)
    cfg["batch_size"] = clamp_int(cfg.get("batch_size"), 1, 16, 4)

    minutes = cfg.get("keep_alive_minutes")
    if minutes is None:
        minutes = float(cfg.get("idle_unload_seconds") or 900) / 60.0
    try:
        minutes = max(0.0, min(1440.0, float(minutes)))
    except (TypeError, ValueError):
        minutes = 15.0
    cfg["keep_alive_minutes"] = round(minutes, 1)
    cfg["idle_unload_seconds"] = int(round(minutes * 60))
    cfg["idle_exit_minutes"] = clamp_int(cfg.get("idle_exit_minutes"), 0, 1440, 12)
    return cfg


def as_bool(value, default=False):
    if isinstance(value, bool):
        return value
    if value is None:
        return default
    if isinstance(value, str):
        return value.strip().lower() in ("1", "true", "yes", "on")
    return bool(value)


def clamp_int(value, low, high, default):
    try:
        number = int(value)
    except (TypeError, ValueError):
        return default
    return max(low, min(high, number))


def add_cuda_dll_dirs():
    """把 pip 安装的 CUDA / cuDNN DLL 目录加入搜索路径。"""
    try:
        import site
        paths = []
        roots = []
        try:
            roots.extend(site.getsitepackages())
        except Exception:
            pass
        try:
            roots.append(site.getusersitepackages())
        except Exception:
            pass
        for root in roots:
            for rel in ("nvidia/cublas/bin", "nvidia/cudnn/bin", "nvidia/cuda_runtime/bin", "nvidia/cuda_nvrtc/bin"):
                path = os.path.join(root, *rel.split("/"))
                if os.path.isdir(path):
                    try:
                        os.add_dll_directory(path)
                    except OSError:
                        pass
                    paths.append(path)
        if paths:
            os.environ["PATH"] = os.pathsep.join(paths + [os.environ.get("PATH", "")])
    except Exception:
        pass


def cuda_device_count():
    try:
        import ctranslate2
        return int(ctranslate2.get_cuda_device_count())
    except Exception:
        return 0


def create_model():
    from faster_whisper import WhisperModel

    cfg = CONFIG
    add_cuda_dll_dirs()
    device = str(cfg["device"]).lower()
    if device == "auto":
        device = "cuda" if cuda_device_count() > 0 else "cpu"

    if device == "cuda" and cuda_device_count() <= 0:
        log("未检测到可用的 CUDA 设备，回退到 CPU。")
        device = "cpu"

    compute_type = cfg["compute_type"] if device == "cuda" else "int8"
    cpu_threads = max(4, min(16, (os.cpu_count() or 8)))

    log("加载模型：%s（device=%s, compute_type=%s）" % (cfg["model_name"], device, compute_type))
    started = time.time()
    try:
        model = WhisperModel(
            cfg["model_path"],
            device=device,
            compute_type=compute_type,
            cpu_threads=cpu_threads,
            num_workers=1,
        )
    except Exception as exc:
        if device != "cuda":
            raise
        log("CUDA 加载失败（%s），回退到 CPU int8。" % exc)
        device = "cpu"
        compute_type = "int8"
        model = WhisperModel(
            cfg["model_path"],
            device="cpu",
            compute_type="int8",
            cpu_threads=cpu_threads,
            num_workers=1,
        )

    meta = {
        "device": device,
        "compute_type": compute_type,
        "loaded_at": time.time(),
    }
    log("模型加载完成，用时 %.1f 秒。" % (time.time() - started))
    return model, meta


def get_model():
    global _model, _model_meta, _last_used
    with _model_lock:
        if _model is None:
            _model, _model_meta = create_model()
        _last_used = time.time()
        return _model


def model_is_loaded():
    with _model_lock:
        return _model is not None


def maybe_unload_idle_model():
    global _model, _model_meta
    minutes = CONFIG.get("keep_alive_minutes")
    idle = CONFIG.get("idle_unload_seconds") if minutes is None else int(minutes * 60)
    if not idle or idle <= 0:
        # 0 表示保活常驻，不自动卸载
        return
    with _model_lock:
        if _model is not None and time.time() - _last_used > idle:
            _model = None
            _model_meta = {}
            reset_pipeline()
            gc.collect()
            log("模型已闲置超过 %d 分钟，卸载以释放显存。" % max(1, idle // 60))


def reset_pipeline():
    global _pipeline
    with _pipeline_lock:
        _pipeline = None


def note_activity():
    global _last_activity
    _last_activity = time.time()


def job_started():
    global _active_jobs
    with ACTIVE_LOCK:
        _active_jobs += 1
    note_activity()


def job_finished():
    global _active_jobs
    with ACTIVE_LOCK:
        _active_jobs = max(0, _active_jobs - 1)
    note_activity()


def request_shutdown(reason):
    global _exiting
    with ACTIVE_LOCK:
        if _exiting:
            return
        _exiting = True
    log(reason)
    server = _http_server
    if server is not None:
        threading.Thread(target=server.shutdown, daemon=True).start()


def maybe_exit_idle():
    """无任务空闲超过 idle_exit_minutes 时退出进程；任务中或队列非空时绝不退出。"""
    minutes = clamp_int(CONFIG.get("idle_exit_minutes"), 0, 1440, 12)
    if minutes <= 0:
        return
    with ACTIVE_LOCK:
        if _exiting or _active_jobs > 0 or QUEUE.qsize() > 0:
            return
        idle_seconds = time.time() - _last_activity
    if idle_seconds < minutes * 60:
        return
    request_shutdown("无转写任务已超过 %d 分钟，服务自动退出。" % minutes)


def get_pipeline(model):
    global _pipeline
    with _pipeline_lock:
        if _pipeline is None:
            from faster_whisper import BatchedInferencePipeline
            _pipeline = BatchedInferencePipeline(model=model)
            log("已启用批处理推理管线（BatchedInferencePipeline）。")
        return _pipeline


def format_time(seconds):
    total = max(0, int(seconds))
    hours = total // 3600
    minutes = (total % 3600) // 60
    secs = total % 60
    if hours:
        return "%d:%02d:%02d" % (hours, minutes, secs)
    return "%02d:%02d" % (minutes, secs)


def is_private_host(host):
    host = (host or "").lower()
    if host in ("localhost", "127.0.0.1", "::1"):
        return True
    try:
        ip = ipaddress.ip_address(host)
        return ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved
    except ValueError:
        return False


def validate_audio_url(url):
    parsed = urlparse(str(url or ""))
    if parsed.scheme not in ("http", "https"):
        raise ValueError("音频地址必须是 http/https")
    if not parsed.hostname:
        raise ValueError("音频地址无效")
    if not ALLOW_PRIVATE_AUDIO and is_private_host(parsed.hostname):
        raise ValueError("出于安全考虑，不允许访问本机或内网地址")


def validate_page_url(url):
    """只接受 YouTube watch 页面，避免把本地服务变成任意网页下载器。"""
    parsed = urlparse(str(url or ""))
    if parsed.scheme != "https":
        raise ValueError("视频页面地址必须是 https")
    host = (parsed.hostname or "").lower()
    if host not in ("www.youtube.com", "youtube.com", "m.youtube.com"):
        raise ValueError("只支持 YouTube 视频页面")
    if parsed.path != "/watch":
        raise ValueError("只支持 YouTube watch 页面")
    video_id = (parse_qs(parsed.query).get("v") or [""])[0]
    if not re.match(r"^[0-9A-Za-z_-]{6,}$", video_id):
        raise ValueError("YouTube 视频 ID 无效")
    return "https://www.youtube.com/watch?v=" + video_id


def is_loopback_client(handler):
    """只允许本机进程/扩展调用敏感接口。"""
    host = (handler.client_address or ("",))[0]
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return host in ("localhost", "::1")


def is_extension_origin(handler):
    """允许无 Origin 的本机调用，以及 Chromium/Firefox 扩展来源。"""
    origin = (handler.headers.get("Origin") or "").strip().lower()
    if not origin:
        return True
    return (origin.startswith("chrome-extension://")
            or origin.startswith("extension://")
            or origin.startswith("moz-extension://"))


def ytdlp_command():
    configured = os.environ.get("WHISPER_YTDLP")
    if configured:
        return [configured]
    found = shutil.which(YTDLP) or shutil.which("yt-dlp.exe")
    if found:
        return [found]
    try:
        import yt_dlp  # noqa: F401
        return [sys.executable, "-m", "yt_dlp"]
    except Exception:
        raise RuntimeError(
            "未安装 yt-dlp。请运行 whisper-service\\setup.ps1，"
            "或在本地运行环境中执行 pip install yt-dlp。"
        )


def extract_audio_from_page(page_url, workdir, dest_path):
    """用 yt-dlp 获取 YouTube 音频；明确不使用浏览器 Cookie。"""
    log("正在用 yt-dlp 获取 YouTube 音频…")
    template = os.path.join(workdir, "source.%(ext)s")
    command = ytdlp_command() + [
        "--no-playlist",
        "--no-warnings",
        "--no-progress",
        "-f", "bestaudio/best",
        "-o", template,
        page_url,
    ]
    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=900)
    except FileNotFoundError:
        raise RuntimeError("找不到 yt-dlp，请检查 WHISPER_YTDLP 或重新运行 setup.ps1。")
    except subprocess.TimeoutExpired:
        raise RuntimeError("yt-dlp 下载超时，请检查网络后重试。")
    if result.returncode != 0:
        detail = (result.stderr or "").strip().splitlines()
        tail = detail[-1][:200] if detail else "未知错误"
        lowered = (result.stderr or "").lower()
        if ("sign in" in lowered or "login" in lowered or "age" in lowered
                or "private" in lowered or "members-only" in lowered):
            raise RuntimeError(
                "该 YouTube 视频需要登录、年龄验证或会员权限；"
                "本扩展不读取浏览器 Cookie，无法转写。"
            )
        raise RuntimeError("yt-dlp 获取音频失败（%s）" % tail)

    files = []
    for name in os.listdir(workdir):
        if not name.startswith("source."):
            continue
        if name.endswith(".part") or name.endswith(".ytdl"):
            continue
        path = os.path.join(workdir, name)
        if os.path.isfile(path) and os.path.getsize(path) > 0:
            files.append(path)
    if not files:
        raise RuntimeError("yt-dlp 没有下载到音频文件。")
    source = max(files, key=os.path.getsize)
    extract_audio(source, "https://www.youtube.com/", dest_path)


def extract_audio(audio_url, referer, dest_path):
    """用 ffmpeg 直接把音频流解码为 16k 单声道 wav，避免额外下载文件。"""
    command = [FFMPEG, "-hide_banner", "-loglevel", "error", "-nostdin", "-y"]
    if str(audio_url).startswith(("http://", "https://")):
        headers = (
            "Referer: %s\r\n"
            "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/120.0 Safari/537.36\r\n"
        ) % (referer or "https://www.bilibili.com/")
        command += ["-headers", headers, "-i", audio_url]
    else:
        command += ["-i", audio_url]
    command += ["-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", dest_path]

    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=900)
    except subprocess.TimeoutExpired:
        raise RuntimeError("音频下载超时，请检查网络后重试")
    if result.returncode != 0 or not os.path.isfile(dest_path) or os.path.getsize(dest_path) < 1024:
        detail = (result.stderr or "").strip().splitlines()
        tail = detail[-1][:160] if detail else "未知错误"
        raise RuntimeError("音频下载或转码失败（%s）" % tail)


VAD_PARAMETERS = {"min_silence_duration_ms": 500, "speech_pad_ms": 200}


def is_oom_error(exc):
    text = str(exc).lower()
    return (
        "out of memory" in text
        or "cuda failed" in text
        or ("cuda" in text and "alloc" in text)
        or "cudnn_status_alloc" in text
        or "cublas_status_alloc" in text
    )


def collect_segments(segments, info, on_progress=None):
    duration = float(getattr(info, "duration", 0) or 0)
    detected = getattr(info, "language", "") or ""
    lines = []
    for segment in segments:
        text = (segment.text or "").strip()
        if text:
            lines.append("[%s] %s" % (format_time(segment.start), text))
        if on_progress and duration > 0:
            on_progress(min(0.99, max(0.0, float(segment.end) / duration)))
    return "\n".join(lines), {
        "duration": duration,
        "language": detected,
        "language_probability": float(getattr(info, "language_probability", 0) or 0),
    }


def transcribe_standard(wav_path, on_progress, model, beam_size, language):
    segments, info = model.transcribe(
        wav_path,
        language=language,
        beam_size=beam_size,
        vad_filter=True,
        vad_parameters=VAD_PARAMETERS,
        condition_on_previous_text=False,
    )
    return collect_segments(segments, info, on_progress)


def transcribe_batched(wav_path, on_progress, model, batch_size, beam_size, language):
    pipeline = get_pipeline(model)
    segments, info = pipeline.transcribe(
        wav_path,
        language=language,
        beam_size=beam_size,
        batch_size=batch_size,
        vad_filter=True,
        vad_parameters=VAD_PARAMETERS,
        condition_on_previous_text=False,
        without_timestamps=False,
    )
    return collect_segments(segments, info, on_progress)


def transcribe_wav(wav_path, on_progress=None, model=None):
    if model is None:
        model = get_model()
    language = CONFIG.get("language") or None
    if language == "auto":
        language = None

    if as_bool(CONFIG.get("speed_mode"), True):
        wanted = clamp_int(CONFIG.get("batch_size"), 1, 16, 4)
        beam = clamp_int(CONFIG.get("speed_beam_size"), 1, 5, 1)
        sizes = []
        for candidate in (wanted, 4, 2, 1):
            if candidate not in sizes:
                sizes.append(candidate)

        last_error = None
        for size in sizes:
            try:
                text, meta = transcribe_batched(wav_path, on_progress, model, size, beam, language)
                meta.update({
                    "speed_mode": True,
                    "batch_size": size,
                    "beam_size": beam,
                    "fallback": "" if size == wanted else (
                        "显存不足，批大小已从 %d 降到 %d" % (wanted, size)
                    ),
                })
                if size != wanted:
                    log("显存不足，批大小自动降为 %d。" % size)
                return text, meta
            except Exception as exc:
                if not is_oom_error(exc):
                    raise
                last_error = exc
                log("批大小 %d 显存不足：%s" % (size, str(exc)[:120]))
                gc.collect()
                if size <= 1:
                    break

        # 批处理的最小批次仍不足：退回普通推理（保留 beam=1，仍比默认 beam=5 快）
        log("批处理显存仍不足，改用普通推理（beam=%d）。" % beam)
        text, meta = transcribe_standard(wav_path, on_progress, model, beam, language)
        meta.update({
            "speed_mode": False,
            "batch_size": 0,
            "beam_size": beam,
            "fallback": "批处理显存不足，已改用普通推理" + (
                "（%s）" % str(last_error)[:80] if last_error else ""
            ),
        })
        return text, meta

    beam = clamp_int(CONFIG.get("beam_size"), 1, 5, 5)
    text, meta = transcribe_standard(wav_path, on_progress, model, beam, language)
    meta.update({
        "speed_mode": False,
        "batch_size": 0,
        "beam_size": beam,
        "fallback": "",
    })
    return text, meta


def run_job(job):
    job_started()
    job["status"] = "running"
    job["started"] = time.time()
    job["stage"] = "preparing"
    started = time.time()
    timings = {}

    try:
        with tempfile.TemporaryDirectory(prefix="vsa-", dir=CONFIG["temp_dir"]) as workdir:
            wav_path = os.path.join(workdir, "audio.wav")

            phase = time.time()
            log("任务 %s：获取音频并转码…" % job["id"][:8])
            if job.get("page_url"):
                extract_audio_from_page(job["page_url"], workdir, wav_path)
            else:
                extract_audio(job["audio_url"], job["referer"], wav_path)
            timings["download_decode"] = round(time.time() - phase, 2)

            job["stage"] = "loading"
            job["elapsed"] = time.time() - started
            phase = time.time()
            already_loaded = model_is_loaded()
            model = get_model()
            timings["model_load"] = 0.0 if already_loaded else round(time.time() - phase, 2)

            job["stage"] = "transcribing"
            job["progress"] = 0.0

            def on_progress(value):
                job["progress"] = value
                job["elapsed"] = time.time() - started

            phase = time.time()
            text, meta = transcribe_wav(wav_path, on_progress, model)
            timings["transcribe"] = round(time.time() - phase, 2)

            job["stage"] = "cleanup"
            job["elapsed"] = time.time() - started
            cleanup_started = time.time()

        timings["cleanup"] = round(max(0.0, time.time() - cleanup_started), 2)
        audio_duration = float(meta.get("duration") or 0)
        timings["audio_duration"] = round(audio_duration, 1)
        timings["realtime_factor"] = (
            round(audio_duration / timings["transcribe"], 2) if timings["transcribe"] > 0 else 0.0
        )
        timings["speed_mode"] = bool(meta.get("speed_mode"))
        timings["batch_size"] = int(meta.get("batch_size") or 0)
        timings["beam_size"] = int(meta.get("beam_size") or 0)
        timings["fallback"] = meta.get("fallback") or ""
        timings["total"] = round(time.time() - started, 2)
        job["timings"] = timings

        job["text"] = text
        job["duration"] = meta.get("duration")
        job["language"] = meta.get("language")
        job["status"] = "done"
        job["stage"] = "done"
        job["progress"] = 1.0
        job["elapsed"] = time.time() - started
        log("任务 %s：完成，%d 字，用时 %.1f 秒（下载/转码 %.1f，加载 %.1f，转写 %.1f，%s）。"
            % (job["id"][:8], len(text), job["elapsed"],
               timings["download_decode"], timings["model_load"], timings["transcribe"],
               "速度模式 batch=%d beam=%d" % (timings["batch_size"], timings["beam_size"])
               if timings["speed_mode"] else "普通模式 beam=%d" % timings["beam_size"]))
    except Exception as exc:
        job["status"] = "error"
        job["stage"] = "error"
        job["error"] = str(exc)
        job["elapsed"] = time.time() - started
        timings["total"] = round(time.time() - started, 2)
        job["timings"] = timings
        log("任务 %s：失败：%s" % (job["id"][:8], exc))
        traceback.print_exc()
    finally:
        job["finished"] = time.time()
        job.pop("audio_url", None)
        job.pop("page_url", None)
        job.pop("referer", None)
        record_stats(job)
        job_finished()


def record_stats(job):
    """只记录耗时等元数据，不记录转写文本。"""
    timings = job.get("timings") or {}
    entry = {
        "time": time.strftime("%Y-%m-%d %H:%M:%S"),
        "title": (job.get("title") or "")[:60],
        "status": job.get("status"),
        "duration": round(float(job.get("duration") or timings.get("audio_duration") or 0), 1),
        "chars": len(job.get("text") or ""),
        "timings": timings,
        "speed_mode": bool(timings.get("speed_mode")),
        "batch_size": int(timings.get("batch_size") or 0),
        "beam_size": int(timings.get("beam_size") or 0),
        "fallback": timings.get("fallback") or "",
    }
    with STATS_LOCK:
        _recent_stats.insert(0, entry)
        del _recent_stats[RECENT_STATS_LIMIT:]


def average_timings(entries, key):
    values = [
        entry["timings"].get(key)
        for entry in entries
        if isinstance(entry.get("timings"), dict)
        and isinstance(entry["timings"].get(key), (int, float))
        and not isinstance(entry["timings"].get(key), bool)
    ]
    if not values:
        return None
    return round(sum(values) / len(values), 2)


def stats_payload():
    with STATS_LOCK:
        recent = list(_recent_stats)
    done = [entry for entry in recent if entry.get("status") == "done"]

    def summarize(group):
        if not group:
            return None
        keys = ("download_decode", "model_load", "transcribe", "cleanup", "total",
                "audio_duration", "realtime_factor")
        result = {key: average_timings(group, key) for key in keys}
        result["runs"] = len(group)
        return result

    speed = [entry for entry in done if entry.get("speed_mode")]
    normal = [entry for entry in done if not entry.get("speed_mode")]
    return {
        "ok": True,
        "version": VERSION,
        "recent": recent,
        "averages": {
            "all": summarize(done),
            "speed": summarize(speed),
            "normal": summarize(normal),
        },
        "config": public_config(),
    }


def public_config():
    return {
        "language": CONFIG.get("language") or "auto",
        "device": _model_meta.get("device") or CONFIG.get("device"),
        "compute_type": _model_meta.get("compute_type") or CONFIG.get("compute_type"),
        "beam_size": clamp_int(CONFIG.get("beam_size"), 1, 5, 5),
        "speed_mode": as_bool(CONFIG.get("speed_mode"), True),
        "speed_beam_size": clamp_int(CONFIG.get("speed_beam_size"), 1, 5, 1),
        "batch_size": clamp_int(CONFIG.get("batch_size"), 1, 16, 4),
        "keep_alive_minutes": float(CONFIG.get("keep_alive_minutes") or 0),
        "idle_exit_minutes": clamp_int(CONFIG.get("idle_exit_minutes"), 0, 1440, 12),
        "idle_unload_seconds": int(CONFIG.get("idle_unload_seconds") or 0),
        "pipeline_ready": _pipeline is not None,
        "loaded": _model is not None,
    }


def update_config(patch):
    """更新运行时配置并写回 config.json；返回更新后的公开配置。"""
    changed = False
    if "speed_mode" in patch:
        CONFIG["speed_mode"] = as_bool(patch.get("speed_mode"), True)
        changed = True
    if "beam_size" in patch:
        CONFIG["beam_size"] = clamp_int(patch.get("beam_size"), 1, 5, 5)
        changed = True
    if "speed_beam_size" in patch:
        CONFIG["speed_beam_size"] = clamp_int(patch.get("speed_beam_size"), 1, 5, 1)
        changed = True
    if "batch_size" in patch:
        CONFIG["batch_size"] = clamp_int(patch.get("batch_size"), 1, 16, 4)
        changed = True
    if "keep_alive_minutes" in patch:
        try:
            minutes = max(0.0, min(1440.0, float(patch.get("keep_alive_minutes"))))
        except (TypeError, ValueError):
            raise ValueError("模型保活时间必须是 0～1440 之间的数字")
        CONFIG["keep_alive_minutes"] = round(minutes, 1)
        CONFIG["idle_unload_seconds"] = int(round(minutes * 60))
        changed = True
    if "idle_exit_minutes" in patch:
        try:
            exit_minutes = int(patch.get("idle_exit_minutes"))
        except (TypeError, ValueError):
            raise ValueError("自动退出时间必须是 0～1440 之间的整数分钟")
        CONFIG["idle_exit_minutes"] = max(0, min(1440, exit_minutes))
        changed = True

    if changed:
        persist_config()
        log("配置已更新：速度模式=%s，批大小=%s，保活=%s 分钟"
            % (CONFIG.get("speed_mode"), CONFIG.get("batch_size"), CONFIG.get("keep_alive_minutes")))
    return public_config()


def persist_config():
    keys = ("model_name", "model_path", "device", "compute_type", "temp_dir", "port",
            "language", "beam_size", "speed_mode", "speed_beam_size", "batch_size",
            "keep_alive_minutes", "idle_exit_minutes", "idle_unload_seconds")
    data = {key: CONFIG.get(key) for key in keys}
    tmp_path = CONFIG_PATH + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as handle:
        json.dump(data, handle, ensure_ascii=False, indent=2)
    os.replace(tmp_path, CONFIG_PATH)


def worker_loop():
    while True:
        job_id = QUEUE.get()
        try:
            with JOBS_LOCK:
                job = JOBS.get(job_id)
            if not job:
                continue
            run_job(job)
        except Exception:
            traceback.print_exc()
        finally:
            QUEUE.task_done()


def housekeeping_loop():
    while True:
        try:
            now = time.time()
            with JOBS_LOCK:
                stale = [key for key, job in JOBS.items()
                         if job.get("finished") and now - job["finished"] > JOB_RETENTION_SECONDS]
                for key in stale:
                    JOBS.pop(key, None)
            maybe_unload_idle_model()
            maybe_exit_idle()
            cleanup_stale_temp_dirs()
        except Exception:
            traceback.print_exc()
        time.sleep(60)


def cleanup_stale_temp_dirs():
    """清理异常退出遗留的临时目录（超过 2 小时）。"""
    root = CONFIG["temp_dir"]
    try:
        now = time.time()
        for name in os.listdir(root):
            if not name.startswith("vsa-"):
                continue
            path = os.path.join(root, name)
            try:
                if os.path.isdir(path) and now - os.path.getmtime(path) > 7200:
                    shutil.rmtree(path, ignore_errors=True)
                    log("清理遗留临时目录：%s" % name)
            except OSError:
                pass
    except FileNotFoundError:
        pass


def public_job(job):
    elapsed = float(job.get("elapsed") or 0)
    if job["status"] == "running" and job.get("started"):
        elapsed = time.time() - job["started"]
    result = {
        "job_id": job["id"],
        "status": job["status"],
        "stage": job.get("stage"),
        "progress": round(float(job.get("progress") or 0), 4),
        "elapsed": round(elapsed, 1),
        "queue_position": 0,
    }
    if job.get("timings"):
        result["timings"] = job.get("timings")
    if job["status"] == "done":
        result["text"] = job.get("text") or ""
        result["duration"] = job.get("duration")
        result["language"] = job.get("language")
    if job["status"] == "error":
        result["error"] = job.get("error") or "转写失败"
    return result


class Handler(BaseHTTPRequestHandler):
    server_version = "VSAWhisper/" + VERSION
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        # 不记录带签名参数的音频 URL
        log("%s %s" % (self.command, self.path.split("?")[0]))

    def send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/health":
            model_path = CONFIG["model_path"]
            self.send_json(200, {
                "ok": True,
                "version": VERSION,
                "model": CONFIG["model_name"],
                "model_path": model_path,
                "model_exists": os.path.isfile(os.path.join(model_path, "model.bin")),
                "device": _model_meta.get("device") or CONFIG["device"],
                "compute_type": _model_meta.get("compute_type") or CONFIG["compute_type"],
                "loaded": _model is not None,
                "language": CONFIG.get("language") or "auto",
                "temp_dir": CONFIG["temp_dir"],
                "queue": QUEUE.qsize(),
                "config": public_config(),
            })
            return

        if path == "/config":
            self.send_json(200, {"ok": True, "config": public_config()})
            return

        if path == "/stats":
            self.send_json(200, stats_payload())
            return

        if path.startswith("/jobs/"):
            job_id = path[len("/jobs/"):].strip()
            with JOBS_LOCK:
                job = JOBS.get(job_id)
            if not job:
                self.send_json(404, {"error": "任务不存在或已过期"})
                return
            payload = public_job(job)
            payload["queue_position"] = QUEUE.qsize()
            self.send_json(200, payload)
            return

        if path == "/":
            self.send_json(200, {
                "service": "视频 AI 助手 · 本地 Whisper（B站 / YouTube）",
                "version": VERSION,
                "endpoints": ["/health", "/config", "/stats", "POST /jobs", "GET /jobs/<id>"]
            })
            return

        self.send_json(404, {"error": "not found"})

    def do_POST(self):
        path = self.path.split("?")[0]

        if path == "/shutdown":
            if not is_loopback_client(self):
                self.send_json(403, {"ok": False, "code": "FORBIDDEN", "error": "只允许本机停止服务"})
                return
            if not is_extension_origin(self):
                self.send_json(403, {"ok": False, "code": "FORBIDDEN", "error": "请求来源不是扩展"})
                return
            with ACTIVE_LOCK:
                if _exiting:
                    self.send_json(200, {"ok": True, "already": True})
                    return
                active = _active_jobs
                queued = QUEUE.qsize()
            if active > 0 or queued > 0:
                self.send_json(409, {
                    "ok": False,
                    "code": "BUSY",
                    "error": "有转写任务正在进行，任务结束后再停止服务",
                    "active_jobs": active,
                    "queue": queued
                })
                return
            request_shutdown("收到停止请求，本地 Whisper 服务退出。")
            self.send_json(200, {"ok": True})
            return

        if path not in ("/jobs", "/config"):
            self.send_json(404, {"error": "not found"})
            return

        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > 64 * 1024:
            self.send_json(400, {"error": "请求体无效"})
            return

        if path == "/config":
            try:
                patch = json.loads(self.rfile.read(length).decode("utf-8"))
                if not isinstance(patch, dict):
                    raise ValueError("配置格式无效")
                self.send_json(200, {"ok": True, "config": update_config(patch)})
            except ValueError as exc:
                self.send_json(400, {"error": str(exc)})
            except Exception as exc:
                traceback.print_exc()
                self.send_json(500, {"error": "内部错误：%s" % exc})
            return

        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            if _exiting:
                self.send_json(503, {"error": "服务正在退出，请重新发起转写"})
                return
            audio_url = str(payload.get("audio_url") or "").strip()
            page_url = str(payload.get("page_url") or "").strip()
            if page_url:
                page_url = validate_page_url(page_url)
                audio_url = ""
            elif audio_url:
                validate_audio_url(audio_url)
            else:
                raise ValueError("缺少音频地址或视频页面地址")
            job = {
                "id": uuid.uuid4().hex,
                "status": "queued",
                "stage": "queued",
                "progress": 0.0,
                "created": time.time(),
                "started": None,
                "finished": None,
                "elapsed": 0,
                "text": "",
                "error": None,
                "duration": None,
                "language": None,
                "title": str(payload.get("title") or "")[:200],
                "audio_url": audio_url,
                "page_url": page_url,
                "referer": str(payload.get("referer") or "")[:500],
            }
            with JOBS_LOCK:
                JOBS[job["id"]] = job
            QUEUE.put(job["id"])
            note_activity()
            log("任务 %s：已加入队列（%s）" % (job["id"][:8], job["title"] or "未命名"))
            self.send_json(202, {"job_id": job["id"], "status": "queued"})
        except ValueError as exc:
            self.send_json(400, {"error": str(exc)})
        except Exception as exc:
            traceback.print_exc()
            self.send_json(500, {"error": "内部错误：%s" % exc})


def serve(port):
    global _http_server, _last_activity
    _last_activity = time.time()
    worker = threading.Thread(target=worker_loop, daemon=True, name="vsa-whisper-worker")
    worker.start()
    house = threading.Thread(target=housekeeping_loop, daemon=True, name="vsa-whisper-housekeeping")
    house.start()

    cleanup_stale_temp_dirs()

    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.daemon_threads = True
    _http_server = server
    log("本地 Whisper 服务已启动：http://127.0.0.1:%d" % port)
    log("模型：%s" % CONFIG["model_path"])
    log("临时目录：%s（每个任务结束立即清理）" % CONFIG["temp_dir"])
    log("速度模式：%s（batch=%s, beam=%s）；普通模式 beam=%s；模型保活 %s 分钟"
        % ("开启" if CONFIG.get("speed_mode") else "关闭",
           CONFIG.get("batch_size"),
           CONFIG.get("speed_beam_size"),
           CONFIG.get("beam_size"),
           CONFIG.get("keep_alive_minutes")))
    log("无任务自动退出：%s"
        % ("%s 分钟" % CONFIG.get("idle_exit_minutes") if CONFIG.get("idle_exit_minutes") else "关闭"))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        log("收到退出信号，正在关闭…")
    finally:
        server.server_close()
        maybe_unload_idle_model()
        log("服务已退出。")


def run_cli_file(path):
    """调试用：直接转写本地文件，不经过 HTTP，不保留任何中间文件。"""
    with tempfile.TemporaryDirectory(prefix="vsa-cli-", dir=CONFIG["temp_dir"]) as workdir:
        wav_path = os.path.join(workdir, "audio.wav")
        started = time.time()
        extract_audio(os.path.abspath(path), "", wav_path)
        text, meta = transcribe_wav(wav_path)
    log("完成，用时 %.1f 秒，语言=%s，时长=%.1f 秒" %
        (time.time() - started, meta.get("language"), meta.get("duration") or 0))
    sys.stdout.write(text + "\n")
    return 0


def main():
    parser = argparse.ArgumentParser(description="本地 Whisper 转写服务")
    parser.add_argument("--port", type=int, default=None, help="监听端口，默认读取配置")
    parser.add_argument("--file", type=str, default=None, help="调试用：转写本地音频文件后退出")
    args = parser.parse_args()

    global CONFIG
    CONFIG = load_config()
    if args.port:
        CONFIG["port"] = args.port

    if args.file:
        if not os.path.isfile(args.file):
            log("文件不存在：%s" % args.file)
            return 2
        return run_cli_file(args.file)

    serve(CONFIG["port"])
    return 0


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
        sys.stderr.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
    except Exception:
        pass
    sys.exit(main())
