# Multi-stage CPU container for GCP Cloud Run Jobs
FROM python:3.12-slim AS builder

ENV PIP_NO_CACHE_DIR=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

# Install system dependencies required by OpenCV headless & Pillow
RUN apt-get update && apt-get install -y --no-install-recommends \
    libglib2.0-0 \
    libsm6 \
    libxext6 \
    libxrender1 \
    libgl1 \
    && rm -rf /var/lib/apt/lists/*

RUN python -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"

# Install CPU-only PyTorch first to keep image compact
RUN pip install --upgrade pip && \
    pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu

COPY pyproject.toml README.md ./
COPY src/ ./src/
COPY scripts/ ./scripts/

RUN pip install ".[detect,gcp,vlm]" "transformers>=4.45" "openvino>=2024.4" "onnx>=1.16" && \
    mkdir -p /app/models/hf_cache && \
    python -c "from ultralytics import YOLO; YOLO('/app/models/yolo11n.pt').export(format='openvino', imgsz=960)" && \
    python -c "from PIL import Image; from ultralytics import YOLO; m = YOLO('/app/models/yolo11n_openvino_model', task='detect'); m.predict(Image.new('RGB', (640, 480)), imgsz=960, verbose=False)" && \
    HF_HOME=/app/models/hf_cache python -c "from transformers import AutoImageProcessor, AutoModel; AutoImageProcessor.from_pretrained('facebook/dinov2-small'); AutoModel.from_pretrained('facebook/dinov2-small')"

FROM python:3.12-slim AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/opt/venv/bin:$PATH" \
    TESLA_OSINT_YOLO_WEIGHTS=/app/models/yolo11n_openvino_model \
    HF_HOME=/app/models/hf_cache \
    TRANSFORMERS_OFFLINE=1

RUN apt-get update && apt-get install -y --no-install-recommends \
    libglib2.0-0 \
    libsm6 \
    libxext6 \
    libxrender1 \
    libgl1 \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /opt/venv /opt/venv
COPY --from=builder /app/models /app/models

WORKDIR /app
COPY README.md ./
COPY scripts/ ./scripts/
COPY assets/ ./assets/

# Run as non-root user with fixed UID 1000 matching COS persistent data dir
RUN useradd --uid 1000 --create-home --shell /bin/bash appuser && \
    mkdir -p /app/data && \
    chown -R appuser:appuser /app
USER appuser

ENTRYPOINT ["tesla-osint"]
CMD ["run-cycle", "--geofence", "downtown_core", "--max-cameras", "210", "--min-heuristic", "0.18", "--neg-sample-rate", "0.02", "--verify", "--verify-min-heuristic", "0.28", "--max-verify", "25"]
