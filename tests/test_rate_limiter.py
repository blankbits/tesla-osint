"""Tests for rate-limit safety bounds, sliding window, RPS spacing, and 429 circuit breaker."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from tesla_osint.config import Settings
from tesla_osint.poller import SlidingWindowRateLimiter


def test_settings_hard_rate_limit_bounds() -> None:
    with pytest.raises(ValidationError):
        Settings(max_requests_per_5min=950)
    with pytest.raises(ValidationError):
        Settings(max_requests_per_5min=1000)
    with pytest.raises(ValidationError):
        Settings(max_rps=4.0)
    with pytest.raises(ValidationError):
        Settings(max_concurrency=16)

    ok = Settings(max_requests_per_5min=900, max_rps=3.0, max_concurrency=8)
    assert ok.max_requests_per_5min == 900
    assert ok.max_rps == 3.0


async def test_sliding_window_and_rps_spacing() -> None:
    now = 100.0
    slept: list[float] = []

    def fake_clock() -> float:
        return now

    async def fake_sleep(dt: float) -> None:
        nonlocal now
        slept.append(dt)
        now += dt

    limiter = SlidingWindowRateLimiter(
        max_requests_per_5min=2,
        max_rps=2.0,
        jitter_ms_min=0,
        jitter_ms_max=0,
        window_seconds=300.0,
        clock=fake_clock,
        sleep=fake_sleep,
    )

    await limiter.acquire()
    assert limiter.window_count() == 1
    assert slept == []

    # Second call should sleep 0.5s to respect max_rps=2.0
    await limiter.acquire()
    assert limiter.window_count() == 2
    assert pytest.approx(slept[0], abs=1e-6) == 0.5

    # Third call hits the 2-per-300s window cap and waits until t=400.0
    await limiter.acquire()
    assert now >= 400.0
    assert slept[-1] >= 299.0


async def test_circuit_breaker_pause_on_429() -> None:
    now = 50.0
    slept: list[float] = []

    def fake_clock() -> float:
        return now

    async def fake_sleep(dt: float) -> None:
        nonlocal now
        slept.append(dt)
        now += dt

    limiter = SlidingWindowRateLimiter(
        max_requests_per_5min=100,
        max_rps=10.0,
        jitter_ms_min=0,
        jitter_ms_max=0,
        clock=fake_clock,
        sleep=fake_sleep,
    )
    limiter.record_429(120.0)
    assert limiter.is_paused()
    assert pytest.approx(limiter.pause_remaining(), abs=1e-6) == 120.0

    await limiter.acquire()
    assert pytest.approx(sum(slept), abs=1e-6) == 120.0
    assert not limiter.is_paused()
