"""Standalone, offline Kokoro speech on a loopback OpenAI-compatible endpoint."""

import argparse
import hashlib
import io
import os
import tempfile
import threading
import typing as t
import urllib.request
from pathlib import Path

import onnxruntime as ort
import soundfile as sf
import uvicorn
from fastapi import FastAPI, HTTPException, Request, Response
from kokoro_onnx import Kokoro
from pydantic import BaseModel, ConfigDict, Field
from starlette.middleware.base import RequestResponseEndpoint

MODELS = Path.home() / "local-models"
RELEASE = (
    "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1"
)
ASSETS = (
    (
        "kokoro-v1.0.onnx",
        325505369,
        "beb0d1848dee9a49da392cc3df26958d46cfa35d321edf434f52949153f0df3a",
    ),
    (
        "voices-v1.0.bin",
        28214398,
        "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d",
    ),
)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--download", action="store_true")
    parser.add_argument("--models-dir", type=Path, default=MODELS)
    parser.add_argument(
        "--host", choices=["127.0.0.1", "::1", "localhost"], default="127.0.0.1"
    )
    parser.add_argument("--port", type=int, default=8082)
    args = parser.parse_args()
    if args.download:
        _install(args.models_dir)
        return
    uvicorn.run(create_app(args.models_dir), host=args.host, port=args.port)


class SpeechRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    model: t.Literal["kokoro"] = "kokoro"
    input: str = Field(min_length=1, max_length=10_000)
    voice: str = "bf_lily"
    response_format: t.Literal["wav"] = "wav"
    speed: float = Field(default=1.0, ge=0.5, le=2.0)


def create_app(models_dir: Path) -> FastAPI:
    """Load a verified model once and expose serialised local synthesis."""
    if not all(_verified(models_dir / name, digest) for name, _size, digest in ASSETS):
        raise ValueError("Voice assets missing or corrupt; run make kokoro-setup")
    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    session = ort.InferenceSession(
        str(models_dir / ASSETS[0][0]), options, providers=["CPUExecutionProvider"]
    )
    engine = Kokoro.from_session(session, str(models_dir / ASSETS[1][0]))
    lock = threading.Lock()
    app = FastAPI(title="Kokoro", docs_url=None, redoc_url=None)

    @app.middleware("http")
    async def local_requests(
        request: Request, call_next: RequestResponseEndpoint
    ) -> Response:
        if request.headers.get("origin"):
            return Response(status_code=403)
        if request.method == "POST":
            if request.headers.get("transfer-encoding"):
                return Response(status_code=400)
            size = request.headers.get("content-length", "")
            if not size.isdecimal():
                return Response(status_code=411)
            if int(size) > 65_536:
                return Response(status_code=413)
            if (
                request.headers.get("content-type", "").split(";", 1)[0]
                != "application/json"
            ):
                return Response(status_code=415)
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok", "model": "kokoro"}

    @app.get("/v1/models")
    def models() -> dict[str, object]:
        return {
            "object": "list",
            "data": [{"id": "kokoro", "object": "model", "owned_by": "local"}],
        }

    @app.post("/v1/audio/speech")
    def speech(request: SpeechRequest) -> Response:
        if request.voice not in engine.voices:
            raise HTTPException(400, "Unknown Kokoro voice")
        if not lock.acquire(blocking=False):
            raise HTTPException(429, "Kokoro is busy; try again shortly")
        try:
            language = "en-gb" if request.voice.startswith("b") else "en-us"
            if not request.voice.startswith(("a", "b")):
                raise HTTPException(
                    400, "This endpoint currently supports English voices"
                )
            samples, sample_rate = engine.create(
                request.input, voice=request.voice, speed=request.speed, lang=language
            )
            audio = io.BytesIO()
            sf.write(audio, samples, sample_rate, format="WAV", subtype="PCM_16")
            return Response(audio.getvalue(), media_type="audio/wav")
        finally:
            lock.release()

    return app


def _install(directory: Path) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    for name, size, digest in ASSETS:
        target = directory / name
        if _verified(target, digest):
            continue
        temporary: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(dir=directory, delete=False) as output:
                temporary = Path(output.name)
                with urllib.request.urlopen(
                    f"{RELEASE}/{name}", timeout=60
                ) as response:
                    total = 0
                    while block := response.read(1024 * 1024):
                        total += len(block)
                        if total > size:
                            raise ValueError(f"Unexpected download size: {name}")
                        output.write(block)
            if total != size or not _verified(temporary, digest):
                raise ValueError(f"Voice asset verification failed: {name}")
            os.replace(temporary, target)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
    print("Local Kokoro voice installed; synthesis runs offline.")


def _verified(path: Path, expected: str) -> bool:
    if not path.is_file():
        return False
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest() == expected


if __name__ == "__main__":
    main()
