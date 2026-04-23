import {
  CircuitBreaker,
  CircuitBreakerOpenError,
  CircuitBreakerOptions,
  CircuitState,
} from './index';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const succeed = <T>(value: T) => (): Promise<T> => Promise.resolve(value);
const fail = (err: unknown = new Error('boom')) => () => Promise.reject(err);

const fastOptions = (
  overrides: Partial<CircuitBreakerOptions> = {},
): Partial<CircuitBreakerOptions> => ({
  failureThreshold: 3,
  resetTimeout: 100,
  successThreshold: 2,
  halfOpenMaxConcurrent: 1,
  ...overrides,
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CircuitBreaker', () => {
  // -----------------------------------------------------------------------
  // Construction & defaults
  // -----------------------------------------------------------------------
  describe('construction', () => {
    it('starts in closed state', () => {
      const cb = new CircuitBreaker();
      expect(cb.getState()).toBe('closed');
    });

    it('accepts partial options', () => {
      const cb = new CircuitBreaker(fastOptions({ failureThreshold: 10 }));
      const metrics = cb.getMetrics();
      // No direct accessor for threshold, but we can verify via behaviour
      expect(metrics.state).toBe('closed');
    });
  });

  // -----------------------------------------------------------------------
  // Closed state behaviour
  // -----------------------------------------------------------------------
  describe('closed state', () => {
    it('passes through successful calls', async () => {
      const cb = new CircuitBreaker(fastOptions());
      const result = await cb.execute(succeed(42));
      expect(result).toBe(42);
    });

    it('counts failures but stays closed below threshold', async () => {
      const cb = new CircuitBreaker(fastOptions({ failureThreshold: 3 }));
      await expect(cb.execute(fail())).rejects.toThrow('boom');
      await expect(cb.execute(fail())).rejects.toThrow('boom');
      expect(cb.getState()).toBe('closed');
      expect(cb.getMetrics().failureCount).toBe(2);
    });

    it('opens after reaching failure threshold', async () => {
      const cb = new CircuitBreaker(fastOptions({ failureThreshold: 2 }));
      await expect(cb.execute(fail())).rejects.toThrow('boom');
      await expect(cb.execute(fail())).rejects.toThrow('boom');
      expect(cb.getState()).toBe('open');
    });

    it('resets failure count on success', async () => {
      const cb = new CircuitBreaker(fastOptions({ failureThreshold: 3 }));
      await expect(cb.execute(fail())).rejects.toThrow();
      await expect(cb.execute(fail())).rejects.toThrow();
      await cb.execute(succeed('ok'));
      // success in closed state resets failure counter
      expect(cb.getMetrics().failureCount).toBe(0);
    });
  });

  // -----------------------------------------------------------------------
  // Open state behaviour
  // -----------------------------------------------------------------------
  describe('open state', () => {
    it('rejects calls with CircuitBreakerOpenError', async () => {
      const cb = new CircuitBreaker(fastOptions({ failureThreshold: 1 }));
      await expect(cb.execute(fail())).rejects.toThrow();
      await expect(cb.execute(succeed(1))).rejects.toThrow('Circuit breaker is open');
    });

    it('transitions to half-open after resetTimeout', async () => {
      const cb = new CircuitBreaker(fastOptions({ failureThreshold: 1, resetTimeout: 50 }));
      await expect(cb.execute(fail())).rejects.toThrow();
      expect(cb.getState()).toBe('open');

      // Wait for resetTimeout
      await sleep(80);

      // The next execute should be allowed (triggers half-open transition)
      const result = await cb.execute(succeed('probe'));
      expect(result).toBe('probe');
      expect(cb.getState()).toBe('half-open');
    });

    it('tracks openedAt timestamp', async () => {
      const cb = new CircuitBreaker(fastOptions({ failureThreshold: 1 }));
      const before = Date.now();
      await expect(cb.execute(fail())).rejects.toThrow();
      const metrics = cb.getMetrics();
      expect(metrics.openedAt).toBeGreaterThanOrEqual(before);
    });
  });

  // -----------------------------------------------------------------------
  // Half-open state behaviour
  // -----------------------------------------------------------------------
  describe('half-open state', () => {
    it('closes after enough consecutive successes', async () => {
      const cb = new CircuitBreaker(fastOptions({ failureThreshold: 1, resetTimeout: 50, successThreshold: 2 }));
      await expect(cb.execute(fail())).rejects.toThrow();
      expect(cb.getState()).toBe('open');

      await sleep(80);

      // Two successes to close
      await cb.execute(succeed(1));
      expect(cb.getState()).toBe('half-open');
      await cb.execute(succeed(2));
      expect(cb.getState()).toBe('closed');
    });

    it('re-opens on any failure', async () => {
      const cb = new CircuitBreaker(fastOptions({ failureThreshold: 1, resetTimeout: 50, successThreshold: 2 }));
      await expect(cb.execute(fail())).rejects.toThrow();
      await sleep(80);

      // One success then a failure
      await cb.execute(succeed(1));
      await expect(cb.execute(fail())).rejects.toThrow();
      expect(cb.getState()).toBe('open');
    });

    it('rejects if halfOpenMaxConcurrent is exceeded', async () => {
      const cb = new CircuitBreaker(fastOptions({ failureThreshold: 1, resetTimeout: 50, halfOpenMaxConcurrent: 1 }));
      await expect(cb.execute(fail())).rejects.toThrow();
      await sleep(80);

      // First call is slow; second should be rejected
      let resolveFirst: () => void;
      const slowCall = () => new Promise<void>((resolve) => { resolveFirst = resolve; });

      const first = cb.execute(slowCall);
      // While first is in-flight, second should be rejected
      await expect(cb.execute(succeed(1))).rejects.toThrow('Circuit breaker is open');

      resolveFirst!();
      await first;
    });
  });

  // -----------------------------------------------------------------------
  // Metrics
  // -----------------------------------------------------------------------
  describe('metrics', () => {
    it('tracks totals', async () => {
      const cb = new CircuitBreaker(fastOptions({ failureThreshold: 10 }));
      await cb.execute(succeed(1));
      await cb.execute(succeed(2));
      await expect(cb.execute(fail())).rejects.toThrow();

      const m = cb.getMetrics();
      expect(m.totalCalls).toBe(3);
      expect(m.totalSuccesses).toBe(2);
      expect(m.totalFailures).toBe(1);
      expect(m.lastSuccessTime).toBeGreaterThan(0);
      expect(m.lastFailureTime).toBeGreaterThan(0);
    });
  });

  // -----------------------------------------------------------------------
  // isCallable
  // -----------------------------------------------------------------------
  describe('isCallable', () => {
    it('returns true in closed state', () => {
      const cb = new CircuitBreaker(fastOptions());
      expect(cb.isCallable()).toBe(true);
    });

    it('returns false in open state before timeout', async () => {
      const cb = new CircuitBreaker(fastOptions({ failureThreshold: 1, resetTimeout: 5000 }));
      await expect(cb.execute(fail())).rejects.toThrow();
      expect(cb.isCallable()).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // forceState
  // -----------------------------------------------------------------------
  describe('forceState', () => {
    it('transitions to the given state', () => {
      const cb = new CircuitBreaker(fastOptions());
      cb.forceState('open');
      expect(cb.getState()).toBe('open');
      expect(cb.getMetrics().openedAt).toBeGreaterThan(0);
    });

    it('fires onStateChange callback', () => {
      const transitions: Array<[CircuitState, CircuitState]> = [];
      const cb = new CircuitBreaker({
        ...fastOptions(),
        onStateChange: (old, cur) => transitions.push([old, cur]),
      });
      cb.forceState('open');
      expect(transitions).toEqual([['closed', 'open']]);
    });
  });

  // -----------------------------------------------------------------------
  // Event callbacks
  // -----------------------------------------------------------------------
  describe('callbacks', () => {
    it('invokes onSuccess', async () => {
      let called = false;
      const cb = new CircuitBreaker({ ...fastOptions(), onSuccess: () => { called = true; } });
      await cb.execute(succeed(1));
      expect(called).toBe(true);
    });

    it('invokes onFailure', async () => {
      let called = false;
      const cb = new CircuitBreaker({ ...fastOptions(), onFailure: () => { called = true; } });
      await expect(cb.execute(fail())).rejects.toThrow();
      expect(called).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // CircuitBreakerOpenError
  // -----------------------------------------------------------------------
  describe('CircuitBreakerOpenError', () => {
    it('has correct properties', () => {
      const err = new CircuitBreakerOpenError(12345);
      expect(err.name).toBe('CircuitBreakerOpenError');
      expect(err.message).toBe('Circuit breaker is open');
      expect(err.openedAt).toBe(12345);
    });

    it('is an instance of Error', () => {
      const err = new CircuitBreakerOpenError(null);
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(CircuitBreakerOpenError);
    });
  });
});

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
