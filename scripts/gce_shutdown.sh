#!/bin/sh
set -eu

# Give the daemon up to 20s on preemption to finish SQLite WAL checkpoint and GCS flush
docker stop -t 20 tesla-osint-daemon >/dev/null 2>&1 || true
