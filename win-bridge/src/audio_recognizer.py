import asyncio
import io
import json
import math
import struct
import sys
import time
import warnings
import wave

import pyaudiowpatch as pyaudio
from shazamio import Shazam


def capture_loopback_pcm(seconds: float = 4.5):
    p = pyaudio.PyAudio()
    try:
        wasapi = p.get_host_api_info_by_type(pyaudio.paWASAPI)
        target = p.get_device_info_by_index(wasapi["defaultOutputDevice"])
        if not target.get("isLoopbackDevice"):
            for loopback in p.get_loopback_device_info_generator():
                if target["name"] in loopback["name"]:
                    target = loopback
                    break

        rate = int(target["defaultSampleRate"])
        channels = int(target["maxInputChannels"])
        chunk = 1024
        stream = p.open(
            format=pyaudio.paInt16,
            channels=channels,
            rate=rate,
            frames_per_buffer=chunk,
            input=True,
            input_device_index=target["index"],
        )
        frames = []
        total_chunks = max(1, int(rate / chunk * seconds))
        for _ in range(total_chunks):
            frames.append(stream.read(chunk, exception_on_overflow=False))
        stream.stop_stream()
        stream.close()
        return b"".join(frames), rate, channels, target["name"]
    finally:
        p.terminate()


def analyze_and_normalize_pcm(raw: bytes, min_rms: float = 8.0):
    count = len(raw) // 2
    if count == 0:
        return raw, 0.0, False
    samples = struct.unpack(f"<{count}h", raw)
    step = max(1, count // 8000)
    sub = samples[::step]
    rms = math.sqrt(sum(s * s for s in sub) / max(1, len(sub)))
    peak = max(abs(s) for s in sub) if sub else 0
    if rms < min_rms or peak == 0:
        return raw, rms, False

    if peak < 12000:
        gain = min(200.0, 20000.0 / peak)
        scaled = [max(-32767, min(32767, int(s * gain))) for s in samples]
        raw = struct.pack(f"<{count}h", *scaled)
    return raw, rms, True


def pcm_to_wav(raw: bytes, rate: int, channels: int) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(raw)
    return buf.getvalue()


async def recognize_once(seconds: float = 4.5):
    started_at_ms = int(time.time() * 1000)
    raw, rate, channels, device_name = capture_loopback_pcm(seconds)
    capture_end_ms = int(time.time() * 1000)
    norm_raw, rms, has_audio = analyze_and_normalize_pcm(raw)

    if not has_audio:
        return {
            "ok": True,
            "hasAudio": False,
            "rms": round(rms, 2),
            "device": device_name,
            "recognizedAtMs": capture_end_ms,
        }

    wav_bytes = pcm_to_wav(norm_raw, rate, channels)
    shazam = Shazam()
    res = await shazam.recognize(wav_bytes)

    track = res.get("track") or {}
    matches = res.get("matches") or []
    offset_sec = None
    if matches and isinstance(matches[0], dict):
        offset_sec = matches[0].get("offset")

    elapsed_since_start_ms = capture_end_ms - started_at_ms
    position_ms = None
    if isinstance(offset_sec, (int, float)):
        position_ms = max(0, int(offset_sec * 1000 + elapsed_since_start_ms * 0.5))

    return {
        "ok": True,
        "hasAudio": True,
        "matched": bool(track.get("title")),
        "rms": round(rms, 2),
        "device": device_name,
        "title": track.get("title"),
        "artist": track.get("subtitle"),
        "offsetSeconds": offset_sec,
        "positionMs": position_ms,
        "recognizedAtMs": capture_end_ms,
    }


def check_once(seconds: float = 0.4):
    raw, _, _, device_name = capture_loopback_pcm(seconds)
    _, rms, has_audio = analyze_and_normalize_pcm(raw)
    return {
        "ok": True,
        "hasAudio": has_audio,
        "rms": round(rms, 2),
        "device": device_name,
        "checkedAtMs": int(time.time() * 1000),
    }


def main():
    warnings.filterwarnings("ignore")
    mode = sys.argv[1] if len(sys.argv) > 1 else "recognize"
    if mode == "check":
        seconds = float(sys.argv[2]) if len(sys.argv) > 2 else 0.4
        result = check_once(seconds)
    else:
        seconds = float(sys.argv[2]) if len(sys.argv) > 2 else 4.5
        result = asyncio.run(recognize_once(seconds))
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
