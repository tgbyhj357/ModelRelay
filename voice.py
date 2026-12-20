"""One local dictation. Audio stays in RAM and only text crosses stdout."""
import json
from pathlib import Path
import sys
import threading
import time

MODEL = Path(sys.prefix) / "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17"
LIMIT = 120


def emit(**event):
    print(json.dumps(event, ensure_ascii=True), flush=True)


def transcribe(samples, rate):
    import numpy as np
    import sherpa_onnx
    # Split long utterances near quiet intervals, keeping every sample.
    engine = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=str(MODEL / "model.int8.onnx"), tokens=str(MODEL / "tokens.txt"),
        num_threads=3, language="auto", use_itn=True)
    parts = []
    while len(samples):
        end = len(samples)
        if end > rate * 28:
            window = max(1, rate // 10)
            region = samples[rate * 18:rate * 18 + window * 90].reshape(90, window)
            end = rate * 18 + int(np.argmin(np.mean(region ** 2, axis=1))) * window + window // 2
        chunk, samples = samples[:end], samples[end:]
        if len(chunk) < rate // 5 or np.max(np.abs(chunk)) < 0.001:
            continue
        stream = engine.create_stream()
        stream.accept_waveform(rate, chunk)
        engine.decode_stream(stream)
        text = stream.result.text.strip()
        if text:
            parts.append(text)
    return "".join(parts)


def main():
    import sounddevice as sd
    done = threading.Event()

    def control():
        # A dropped parent/pipe is cancellation, never permission to keep listening.
        if sys.stdin.readline().strip() != "stop":
            import os
            os._exit(0)
        done.set()

    threading.Thread(target=control, daemon=True).start()
    frames = []
    try:
        rate = int(sd.query_devices(kind="input")["default_samplerate"])
        # Open the microphone before loading the recognition libraries.
        with sd.RawInputStream(samplerate=rate, channels=1, dtype="float32") as mic:
            deadline = time.monotonic() + LIMIT
            emit(state="listening")
            while not done.is_set() and time.monotonic() < deadline:
                data, overflow = mic.read(rate // 10)
                if overflow:
                    raise RuntimeError("input overflow")
                frames.append(bytes(data))
    except Exception:
        emit(error="麦克风不可用或录音中断，请检查 Windows 默认输入设备与桌面应用麦克风权限。")
        return
    emit(state="decoding")
    import numpy as np
    text = transcribe(np.frombuffer(b"".join(frames), dtype=np.float32), rate) if frames else ""
    if text:
        emit(text=text)
    else:
        emit(error="没有听清，请靠近麦克风再试一次。")


if __name__ == "__main__":
    main()
