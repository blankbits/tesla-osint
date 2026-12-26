#!/bin/sh
set -eu

DATA_DIR="/mnt/stateful_partition/tesla-osint"
IMAGE="us-east1-docker.pkg.dev/tesla-osint/tesla-osint/pipeline:latest"
CONTAINER="tesla-osint-daemon"
REGISTRY="https://us-east1-docker.pkg.dev"

mkdir -p "${DATA_DIR}/raw" "${DATA_DIR}/crops" "${DATA_DIR}/context" "${DATA_DIR}/manifests"
chown -R 1000:1000 "${DATA_DIR}"

export DOCKER_CONFIG="/tmp/.docker"
mkdir -p "${DOCKER_CONFIG}"

# Authenticate Docker to Artifact Registry using the VM's metadata access token
TOKEN="$(curl -sf -H 'Metadata-Flavor: Google' \
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token' \
  | sed -n 's/.*"access_token":"\([^"]*\)".*/\1/p')"

if [ -z "${TOKEN}" ]; then
  echo "Failed to fetch metadata access token" >&2
  exit 1
fi

printf '%s' "${TOKEN}" | docker login -u oauth2accesstoken --password-stdin "${REGISTRY}"
unset TOKEN

docker pull "${IMAGE}"
rm -rf "${DOCKER_CONFIG}"
docker rm -f "${CONTAINER}" >/dev/null 2>&1 || true

docker run -d \
  --name "${CONTAINER}" \
  --restart unless-stopped \
  --log-driver=gcplogs \
  -v "${DATA_DIR}:/app/data" \
  -e TESLA_OSINT_GCS_BUCKET=tesla-osint-cctv-us-east1 \
  -e TESLA_OSINT_GCP_PROJECT=tesla-osint \
  -e TESLA_OSINT_VERTEX_LOCATION=global \
  -e TESLA_OSINT_GEMINI_SCREEN_MODEL=gemini-3.5-flash-lite \
  -e TESLA_OSINT_MAX_RPS=2.5 \
  -e TESLA_OSINT_JITTER_MS_MIN=10 \
  -e TESLA_OSINT_JITTER_MS_MAX=30 \
  -e TESLA_OSINT_MAX_CONCURRENCY=6 \
  "${IMAGE}" \
  daemon \
  --geofence austin_metro \
  --interval-sec 300 \
  --yolo-imgsz 960 \
  --min-heuristic 0.18 \
  --neg-sample-rate 0.02 \
  --no-upload-raw \
  --raw-retention-hours 24 \
  --raw-downsample-rate 0.02 \
  --verify \
  --verify-min-heuristic 0.32 \
  --verify-min-embedding 0.35 \
  --stage2-gcs-object models/stage2_dinov2_v3.joblib \
  --pipelined \
  --startup-verify-burst 150 \
  --max-verify 50 \
  --review-every-cycles 0 \
  --retention-every-cycles 3 \
  --data-floor-ts 1798175892
