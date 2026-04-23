// ============================================================================
// ts-circuit-breaker — TypeScript Circuit Breaker
// ============================================================================

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The three canonical circuit-breaker states. */
export type CircuitState = 'closed' | 'open' | 'half-open';

/** Configuration options for a CircuitBreaker instance. */
export interface CircuitBreakerOptions {
  /** Number of consecutive failures before opening the circuit. Default: 5 */
  failureThreshold: number;
  /** Milliseconds to wait in the open state before transitioning to half-open. Default: 30_000 */
  resetTimeout: number;
  /** Number of consecutive successes in half-open state required to close the circuit. Default: 2 */
  successThreshold: number;
  /** Maximum concurrent probe calls allowed in half-open state. Default: 1 */
  halfOpenMaxConcurrent: number;
  /** Optional callback invoked on every state transition. */
  onStateChange?: (oldState: CircuitState, newState: CircuitState) => void;
  /** Optional callback invoked when a tracked call fails. */
  onFailure?: (error: unknown) => void;
  /** Optional callback invoked when a tracked call succeeds. */
  onSuccess?: () => void;
}

/** A frozen snapshot of the circuit breaker's internal metrics. */
export interface CircuitBreakerMetrics {
  state: CircuitState;
  failureCount: number;
  successCount: number;
  totalCalls: number;
  totalFailures: number;
  totalSuccesses: number;
  lastFailureTime: number | null;
  lastSuccessTime: number | null;
  openedAt: number | null;
}

// ---------------------------------------------------------------------------
// CircuitBreaker
// ---------------------------------------------------------------------------

const DEFAULT_OPTIONS: Required<Omit<CircuitBreakerOptions, 'onStateChange' | 'onFailure' | 'onSuccess'>> = {
  failureThreshold: 5,
  resetTimeout: 30_000,
  successThreshold: 2,
  halfOpenMaxConcurrent: 1,
};

/**
 * A generic circuit breaker that wraps async operations with fault-tolerance.
 *
 * States:
 * - **Closed** — requests flow through normally; failures are counted.
 * - **Open** — all requests are rejected immediately; after `resetTimeout` the
 *   circuit transitions to half-open.
 * - **Half-open** — a limited number of probe requests are allowed; enough
 *   consecutive successes close the circuit, while any failure re-opens it.
 */
export class CircuitBreaker {
  private readonly options: Required<Pick<CircuitBreakerOptions, keyof typeof DEFAULT_OPTIONS>> &
    Pick<CircuitBreakerOptions, 'onStateChange' | 'onFailure' | 'onSuccess'>;

  private state: CircuitState = 'closed';
  private failureCount = 0;
  private successCount = 0;
  private halfOpenInFlight = 0;

  // Cumulative metrics
  private totalCalls = 0;
  private totalFailures = 0;
  private totalSuccesses = 0;
  private lastFailureTime: number | null = null;
  private lastSuccessTime: number | null = null;
  private openedAt: number | null = null;

  constructor(options: Partial<CircuitBreakerOptions> = {}) {
    this.options = {
      failureThreshold: options.failureThreshold ?? DEFAULT_OPTIONS.failureThreshold,
      resetTimeout: options.resetTimeout ?? DEFAULT_OPTIONS.resetTimeout,
      successThreshold: options.successThreshold ?? DEFAULT_OPTIONS.successThreshold,
      halfOpenMaxConcurrent: options.halfOpenMaxConcurrent ?? DEFAULT_OPTIONS.halfOpenMaxConcurrent,
      onStateChange: options.onStateChange,
      onFailure: options.onFailure,
      onSuccess: options.onSuccess,
    };
  }

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------

  /** Execute `fn` through the circuit breaker. */
  async execute<T>(fn: () => Promise<T>): Promise<T> {
    this.totalCalls++;

    // Attempt automatic transition from open → half-open
    if (this.state === 'open') {
      this.tryTransitionToHalfOpen();
    }

    if (this.state === 'open') {
      throw new CircuitBreakerOpenError(this.openedAt);
    }

    if (this.state === 'half-open') {
      if (this.halfOpenInFlight >= this.options.halfOpenMaxConcurrent) {
        throw new CircuitBreakerOpenError(this.openedAt);
      }
      this.halfOpenInFlight++;
      try {
        const result = await fn();
        this.recordSuccess();
        return result;
      } catch (err) {
        this.recordFailure();
        throw err;
      } finally {
        this.halfOpenInFlight--;
      }
    }

    // state === 'closed'
    try {
      const result = await fn();
      this.recordSuccess();
      return result;
    } catch (err) {
      this.recordFailure();
      throw err;
    }
  }

  /** Return a snapshot of the current metrics. */
  getMetrics(): CircuitBreakerMetrics {
    return {
      state: this.state,
      failureCount: this.failureCount,
      successCount: this.successCount,
      totalCalls: this.totalCalls,
      totalFailures: this.totalFailures,
      totalSuccesses: this.totalSuccesses,
      lastFailureTime: this.lastFailureTime,
      lastSuccessTime: this.lastSuccessTime,
      openedAt: this.openedAt,
    };
  }

  /** Current state of the circuit. */
  getState(): CircuitState {
    return this.state;
  }

  /** Returns `true` when requests are allowed through. */
  isCallable(): boolean {
    if (this.state === 'closed') return true;
    if (this.state === 'half-open') {
      return this.halfOpenInFlight < this.options.halfOpenMaxConcurrent;
    }
    // open — but maybe it's time to try half-open
    const now = Date.now();
    if (this.openedAt !== null && now - this.openedAt >= this.options.resetTimeout) {
      return true;
    }
    return false;
  }

  /** Force the circuit into a specific state (useful for testing / admin). */
  forceState(newState: CircuitState): void {
    const oldState = this.state;
    if (oldState === newState) return;

    this.state = newState;
    if (newState === 'open') {
      this.openedAt = Date.now();
      this.failureCount = 0;
      this.successCount = 0;
    } else if (newState === 'closed') {
      this.openedAt = null;
      this.failureCount = 0;
      this.successCount = 0;
    } else {
      // half-open
      this.successCount = 0;
    }

    this.options.onStateChange?.(oldState, newState);
  }

  // -----------------------------------------------------------------------
  // Internals
  // -----------------------------------------------------------------------

  private tryTransitionToHalfOpen(): void {
    if (this.openedAt === null) return;
    const elapsed = Date.now() - this.openedAt;
    if (elapsed >= this.options.resetTimeout) {
      this.transitionTo('half-open');
    }
  }

  private recordSuccess(): void {
    this.totalSuccesses++;
    this.lastSuccessTime = Date.now();
    this.options.onSuccess?.();

    if (this.state === 'half-open') {
      this.successCount++;
      if (this.successCount >= this.options.successThreshold) {
        this.transitionTo('closed');
      }
    } else {
      // In closed state, a success resets the failure counter
      this.failureCount = 0;
    }
  }

  private recordFailure(): void {
    this.totalFailures++;
    this.lastFailureTime = Date.now();
    this.options.onFailure?.(undefined);

    if (this.state === 'half-open') {
      // Any failure in half-open immediately re-opens
      this.transitionTo('open');
    } else {
      // closed
      this.failureCount++;
      if (this.failureCount >= this.options.failureThreshold) {
        this.transitionTo('open');
      }
    }
  }

  private transitionTo(newState: CircuitState): void {
    const oldState = this.state;
    this.state = newState;

    if (newState === 'open') {
      this.openedAt = Date.now();
      this.failureCount = 0;
      this.successCount = 0;
    } else if (newState === 'closed') {
      this.openedAt = null;
      this.failureCount = 0;
      this.successCount = 0;
    } else {
      // half-open
      this.successCount = 0;
    }

    this.options.onStateChange?.(oldState, newState);
  }
}

// ---------------------------------------------------------------------------
// Error
// ---------------------------------------------------------------------------

/**
 * Thrown when the circuit is open and the call was rejected.
 */
export class CircuitBreakerOpenError extends Error {
  /** Timestamp (ms since epoch) when the circuit was opened. */
  public readonly openedAt: number | null;

  constructor(openedAt: number | null) {
    super('Circuit breaker is open');
    this.name = 'CircuitBreakerOpenError';
    this.openedAt = openedAt;
  }
}
