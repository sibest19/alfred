"""Speech-to-text over HTTP: Parakeet (NeMo TDT, ONNX) on an Intel GPU through OpenVINO, or on the CPU.

POST /transcribe                 raw audio body (any format ffmpeg reads) or multipart field "file"
POST /v1/audio/transcriptions    OpenAI-style multipart ("file"; "model" is ignored)
GET  /health                     200 once the model is loaded and warmed up
"""

import json
import logging
import os
import subprocess
import tempfile
import threading
import time
from pathlib import Path

import numpy as np
import onnx_asr
import onnxruntime as ort
from fastapi import FastAPI, HTTPException, Request
from huggingface_hub import snapshot_download
from starlette.concurrency import run_in_threadpool
# request.form() returns Starlette's UploadFile; FastAPI's is a subclass, so isinstance against it is always False
from starlette.datastructures import UploadFile

MODEL_REPO = os.environ.get("MODEL_REPO", "Masterx/parakeet-tdt-0.6b-ultra-onnx")
MODEL_TYPE = os.environ.get("MODEL_TYPE", "nemo-parakeet-tdt-0.6b-v3")
MODEL_QUANTIZATION = os.environ.get("MODEL_QUANTIZATION", "fp16") or None  # empty = fp32
MODELS_DIR = Path(os.environ.get("MODELS_DIR", "/models"))
DEVICE = os.environ.get("DEVICE", "GPU").upper()  # GPU (OpenVINO) | CPU
MAX_SECONDS = int(os.environ.get("MAX_SECONDS", "1200"))
OPENVINO_CACHE_DIR = os.environ.get("OPENVINO_CACHE_DIR", "")

logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("transcriber")

app = FastAPI(title="transcriber")
state: dict = {"model": None, "error": None}
lock = threading.Lock()  # one inference at a time: one GPU, and voice notes are short


def model_files() -> Path:
    suffix = f".{MODEL_QUANTIZATION}" if MODEL_QUANTIZATION else ""
    patterns = ["config.json", "vocab.txt", f"encoder-model{suffix}.onnx", f"decoder_joint-model{suffix}.onnx"]
    if not MODEL_QUANTIZATION:
        patterns.append("encoder-model.onnx.data")
    target = MODELS_DIR / MODEL_REPO.replace("/", "__")
    return Path(snapshot_download(MODEL_REPO, local_dir=target, allow_patterns=patterns))


def model_options():
    if DEVICE == "CPU":
        return {"providers": ["CPUExecutionProvider"]}
    if DEVICE != "GPU":
        raise ValueError("DEVICE must be CPU or GPU")
    import onnxruntime_ep_openvino as openvino_ep

    ort.register_execution_provider_library("openvino_ep", openvino_ep.get_library_path())
    devices = [device for device in ort.get_ep_devices()
               if device.ep_name == openvino_ep.get_ep_name()
               and device.device.type == ort.OrtHardwareDeviceType.GPU]
    if not devices:
        raise RuntimeError("No OpenVINO Intel GPU found; use DEVICE=CPU for CPU inference")
    options = {}
    # Keep caching opt-in until cache restart behavior is validated with the new plugin on Intel GPU.
    if OPENVINO_CACHE_DIR:
        Path(OPENVINO_CACHE_DIR).mkdir(parents=True, exist_ok=True)
        options["load_config"] = json.dumps({"GPU": {"CACHE_DIR": OPENVINO_CACHE_DIR}})
    session = ort.SessionOptions()
    session.add_provider_for_devices([devices[0]], options)
    log.info("selected OpenVINO GPU: %s", devices[0].ep_metadata)
    # onnx-asr's default providers override SessionOptions; isolate GPU options to encoder/decoder.
    return {"providers": ["CPUExecutionProvider"], "asr_config": {"sess_options": session}}


def load() -> None:
    try:
        started = time.monotonic()
        path = model_files()
        model = onnx_asr.load_model(MODEL_TYPE, path, quantization=MODEL_QUANTIZATION, **model_options())
        # The first GPU run compiles the kernels.
        model.recognize(np.zeros(16000, dtype=np.float32))
        state["model"] = model
        log.info("model %s (%s) ready on %s in %.1fs", MODEL_REPO, MODEL_QUANTIZATION or "fp32", DEVICE,
                 time.monotonic() - started)
    except Exception as err:  # keep serving /health with the error
        state["error"] = repr(err)
        log.exception("model load failed")


threading.Thread(target=load, daemon=True).start()


def cpu_model():
    """CPU copy of the model, loaded on first need (a few seconds)."""
    if state.get("cpu") is None:
        state["cpu"] = onnx_asr.load_model(MODEL_TYPE, model_files(), quantization=MODEL_QUANTIZATION,
                                           providers=["CPUExecutionProvider"])
    return state["cpu"]


def decode(audio: bytes) -> np.ndarray:
    """Any input format to 16 kHz mono float32 via ffmpeg."""
    try:
        # A file, not a pipe: phones write an .m4a's index at its end, and ffmpeg, unable to seek back in a pipe,
        # decodes such a recording to nothing and still exits 0.
        with tempfile.NamedTemporaryFile() as source:
            source.write(audio)
            source.flush()
            out = subprocess.run(
                ["ffmpeg", "-nostdin", "-loglevel", "error", "-i", source.name, "-t", str(MAX_SECONDS),
                 "-ac", "1", "-ar", "16000", "-f", "f32le", "pipe:1"],
                capture_output=True, check=True, timeout=120,
            ).stdout
    except subprocess.CalledProcessError as err:
        raise HTTPException(400, f"cannot decode audio: {err.stderr.decode(errors='replace')[:300]}") from err
    return np.frombuffer(out, dtype=np.float32)


def transcribe(audio: bytes) -> dict:
    model = state["model"]
    if model is None:
        raise HTTPException(503, state["error"] or "model is loading")
    if not audio:
        raise HTTPException(400, "empty body")
    wave = decode(audio)
    started = time.monotonic()
    with lock:
        try:
            text = model.recognize(wave) if len(wave) else ""
        except Exception:
            if DEVICE == "CPU":
                raise
            # OpenVINO's GPU plugin occasionally returns a wrongly shaped encoder output for some input
            # lengths (onnx-asr then asserts): redo that clip on the CPU.
            log.warning("GPU inference failed for %.1fs of audio, retrying on the CPU", len(wave) / 16000, exc_info=True)
            text = cpu_model().recognize(wave)
    elapsed = time.monotonic() - started
    seconds = len(wave) / 16000
    log.info("transcribed %.1fs of audio in %.2fs", seconds, elapsed)
    return {"text": str(text).strip(), "duration_s": round(seconds, 2), "elapsed_s": round(elapsed, 3)}


async def body_audio(request: Request) -> bytes:
    if request.headers.get("content-type", "").startswith("multipart/form-data"):
        form = await request.form()
        file = form.get("file")
        if not isinstance(file, UploadFile):
            raise HTTPException(400, 'multipart needs a "file" field')
        return await file.read()
    return await request.body()


# ffmpeg and the model run in a worker thread, so /health still answers during a long transcription
@app.post("/transcribe")
async def post_transcribe(request: Request):
    return await run_in_threadpool(transcribe, await body_audio(request))


@app.post("/v1/audio/transcriptions")
async def openai_transcriptions(request: Request):
    return {"text": (await run_in_threadpool(transcribe, await body_audio(request)))["text"]}


# async: a sync handler would wait for the same thread pool the queued transcriptions hold
@app.get("/health")
async def health():
    if state["model"] is None:
        raise HTTPException(503, state["error"] or "model is loading")
    return {"model": MODEL_REPO, "quantization": MODEL_QUANTIZATION or "fp32", "device": DEVICE}
