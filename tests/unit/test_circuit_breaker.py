# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Comprehensive tests for circuit breaker utility."""

import time

import pytest

from openviking.models.model_error import ModelError, ModelErrorKind
from openviking.utils.circuit_breaker import CircuitBreaker, CircuitBreakerOpen


class TestCircuitBreaker:
    """Test CircuitBreaker class."""

    def test_initial_state_is_closed(self):
        """Test circuit breaker starts in CLOSED state."""
        cb = CircuitBreaker()
        cb.check()  # Should not raise

    def test_record_success_keeps_closed(self):
        """Test recording success keeps breaker closed."""
        cb = CircuitBreaker()
        cb.record_success()
        cb.check()  # Should not raise

    def test_trip_on_threshold(self):
        """Test breaker trips after reaching failure threshold."""
        cb = CircuitBreaker(failure_threshold=3)

        # Record 3 failures
        for _ in range(3):
            cb.record_failure(ModelError(ModelErrorKind.TRANSIENT_SERVICE_ERROR, "500 Error"))

        with pytest.raises(CircuitBreakerOpen):
            cb.check()

    def test_no_trip_before_threshold(self):
        """Test breaker doesn't trip before threshold."""
        cb = CircuitBreaker(failure_threshold=5)

        # Record 4 failures (below threshold)
        for _ in range(4):
            cb.record_failure(ModelError(ModelErrorKind.TRANSIENT_SERVICE_ERROR, "500 Error"))

        cb.check()  # Should not raise

    def test_request_and_auth_errors_do_not_trip_breaker(self):
        """Request-level and auth/permission errors must not trip the shared breaker."""
        cb = CircuitBreaker(failure_threshold=1)

        for kind in (
            ModelErrorKind.AUTHENTICATION_ERROR,
            ModelErrorKind.PERMISSION_DENIED,
            ModelErrorKind.INPUT_TOO_LARGE,
            ModelErrorKind.INVALID_REQUEST,
        ):
            cb.record_failure(ModelError(kind, kind.value))

        cb.check()
        assert cb._failure_count == 0

    def test_success_resets_failure_count(self):
        """Test success resets failure count."""
        cb = CircuitBreaker(failure_threshold=3)

        # Record 2 failures
        cb.record_failure(Exception("500 Error"))
        cb.record_failure(Exception("500 Error"))

        # Success should reset count
        cb.record_success()

        # Now 2 more failures shouldn't trip (count reset to 0)
        cb.record_failure(Exception("500 Error"))
        cb.record_failure(Exception("500 Error"))

        cb.check()  # Should not raise

    def test_half_open_allows_probe(self):
        """Test HALF_OPEN state allows probe request."""
        cb = CircuitBreaker(failure_threshold=1, reset_timeout=0.1)

        # Trip the breaker
        cb.record_failure(Exception("500 Error"))

        # Wait for reset timeout
        time.sleep(0.15)

        # Should transition to HALF_OPEN and allow probe
        cb.check()  # Should not raise

    def test_half_open_to_closed_on_success(self):
        """Test HALF_OPEN transitions to CLOSED on success."""
        cb = CircuitBreaker(failure_threshold=1, reset_timeout=0.1)

        # Trip the breaker
        cb.record_failure(Exception("500 Error"))
        time.sleep(0.15)

        # Transition to HALF_OPEN
        cb.check()

        # Success should close the breaker
        cb.record_success()

        # Should be closed now
        cb.check()  # Should not raise

    def test_half_open_to_open_on_failure(self):
        """Test HALF_OPEN transitions back to OPEN on failure."""
        cb = CircuitBreaker(failure_threshold=1, reset_timeout=0.1)

        # Trip the breaker
        cb.record_failure(Exception("500 Error"))
        time.sleep(0.15)

        # Transition to HALF_OPEN
        cb.check()

        # Failure should reopen
        cb.record_failure(Exception("500 Error"))

        with pytest.raises(CircuitBreakerOpen):
            cb.check()

    def test_retry_after_returns_remaining_time(self):
        """Test retry_after returns remaining time when OPEN."""
        cb = CircuitBreaker(failure_threshold=1, reset_timeout=10.0)

        # Trip the breaker
        cb.record_failure(Exception("500 Error"))

        # retry_after should be > 0
        assert cb.retry_after > 0
        assert cb.retry_after <= 30  # Capped at 30s

    def test_retry_after_returns_zero_when_closed(self):
        """Test retry_after returns 0 when CLOSED."""
        cb = CircuitBreaker()
        assert cb.retry_after == 0

    def test_retry_after_capped_at_30(self):
        """Test retry_after is capped at 30 seconds."""
        cb = CircuitBreaker(failure_threshold=1, reset_timeout=1000.0)

        # Trip the breaker
        cb.record_failure(Exception("500 Error"))

        # Should be capped at 30
        assert cb.retry_after == 30

    def test_thread_safety(self):
        """Test circuit breaker is thread-safe."""
        import threading

        cb = CircuitBreaker(failure_threshold=100)
        errors = []

        def worker():
            try:
                for _ in range(100):
                    cb.record_failure(Exception("500 Error"))
                    cb.check()
            except CircuitBreakerOpen:
                errors.append("open")
            except Exception as e:
                errors.append(e)

        threads = [threading.Thread(target=worker) for _ in range(10)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        # Should not have any unexpected errors
        for e in errors:
            assert e == "open"


class TestCircuitBreakerEdgeCases:
    """Test edge cases for circuit breaker."""

    def test_zero_failure_threshold(self):
        """Test with zero failure threshold (trips immediately)."""
        cb = CircuitBreaker(failure_threshold=0)
        # Zero threshold means any failure trips it
        cb.record_failure(Exception("500 Error"))

        with pytest.raises(CircuitBreakerOpen):
            cb.check()

    def test_negative_reset_timeout(self):
        """Test with negative reset timeout (immediate reset)."""
        cb = CircuitBreaker(failure_threshold=1, reset_timeout=-1.0)

        cb.record_failure(Exception("500 Error"))

        # With negative timeout, should immediately allow transition
        cb.check()  # Should not raise

    def test_multiple_rapid_failures(self):
        """Test multiple rapid failures."""
        cb = CircuitBreaker(failure_threshold=3)

        for _ in range(10):
            cb.record_failure(Exception("500 Error"))

        with pytest.raises(CircuitBreakerOpen):
            cb.check()

    def test_mixed_error_types(self):
        """Test with mixed error types."""
        cb = CircuitBreaker(failure_threshold=5)

        cb.record_failure(Exception("500 Error"))
        cb.record_failure(Exception("429 Rate limit"))
        cb.record_failure(Exception("503 Unavailable"))
        cb.record_failure(Exception("Timeout"))
        cb.record_failure(Exception("Connection reset"))

        with pytest.raises(CircuitBreakerOpen):
            cb.check()

    def test_quota_exceeded_trips_immediately(self):
        """Test breaker trips immediately on quota_exceeded error."""
        cb = CircuitBreaker(failure_threshold=10)

        cb.record_failure(ModelError(ModelErrorKind.QUOTA_EXHAUSTED, "AccountQuotaExceeded"))

        with pytest.raises(CircuitBreakerOpen):
            cb.check()

    def test_quota_exceeded_trips_even_with_high_threshold(self):
        """Test quota_exceeded bypasses failure threshold."""
        cb = CircuitBreaker(failure_threshold=100)

        cb.record_failure(ModelError(ModelErrorKind.QUOTA_EXHAUSTED, "usage quota exceeded"))

        with pytest.raises(CircuitBreakerOpen):
            cb.check()
