import { errorMessage, isTerminal, OffloadEvent, SAFE_METHODS, WorkerRequest } from './protocol';

export type Emit = (event: OffloadEvent) => void;

interface Group {
  readonly controller: AbortController;
  readonly listeners: Set<Emit>;
  /** Set until the first listener has joined, so a synchronous event is never lost. */
  start?: () => Promise<void>;
  /** The non-terminal event already delivered, replayed to whoever joins afterwards. */
  delivered?: OffloadEvent;
}

/**
 * Keeps one network request per key while that request is in flight, and fans its events out to
 * everyone waiting on it. The shared request is aborted only once the last listener leaves.
 */
export class InflightRequests {
  private readonly groups = new Map<string, Group>();

  /** Number of requests currently shared. Exposed for tests and diagnostics. */
  get size(): number {
    return this.groups.size;
  }

  /**
   * Attaches `emit` to the request for `key`, starting it if nothing is running yet. A `null` key
   * is never shared. Returns a function that detaches `emit` again.
   */
  join(
    key: string | null,
    run: (signal: AbortSignal, emit: Emit) => Promise<void>,
    emit: Emit,
  ): () => void {
    const group = (key === null ? undefined : this.groups.get(key)) ?? this.create(key, run);
    group.listeners.add(emit);
    // Without this, a listener joining after the cached copy went out would see only the
    // terminal NOT_MODIFIED, which carries no payload, and end up resolved with no value.
    if (group.delivered) emit(group.delivered);

    const start = group.start;
    if (start) {
      group.start = undefined;
      void start();
    }

    return () => {
      group.listeners.delete(emit);
      if (group.listeners.size === 0) {
        this.forget(key, group);
        group.controller.abort();
      }
    };
  }

  private create(
    key: string | null,
    run: (signal: AbortSignal, emit: Emit) => Promise<void>,
  ): Group {
    const controller = new AbortController();
    const group: Group = { controller, listeners: new Set<Emit>() };
    if (key !== null) this.groups.set(key, group);

    const fanout: Emit = (event) => {
      // Stop sharing before delivery: a listener may start the next request from its callback.
      if (isTerminal(event)) this.forget(key, group);
      else group.delivered = event;
      for (const listener of [...group.listeners]) listener(event);
    };
    group.start = () =>
      run(controller.signal, fanout)
        // A run that throws instead of emitting would leave every listener waiting forever.
        .catch((err) => fanout({ type: 'ERROR', error: { message: errorMessage(err) } }))
        .finally(() => this.forget(key, group));
    return group;
  }

  private forget(key: string | null, group: Group): void {
    if (key !== null && this.groups.get(key) === group) this.groups.delete(key);
  }
}

/**
 * The key two requests must agree on to share one response.
 *
 * Every field of the request counts, not just the ones that decide what comes back: `cacheMode`,
 * `ttl` and `cacheKey` decide what is *done* with it, and the request that created the group is
 * the one whose settings run. Sharing a `'no-store'` request with a `'default'` one would write a
 * response to disk that was asked never to be stored. Safe methods carry no body, so serializing
 * the whole request is both exhaustive and future-proof: a field added later is covered without
 * anyone remembering to add it here.
 *
 * Only read-only methods qualify; anything else returns `null` and is never shared.
 */
export function dedupeKey(request: WorkerRequest): string | null {
  if (!SAFE_METHODS.includes(request.method)) return null;
  return canonical(request);
}

/** JSON with object keys sorted, so two equal requests always produce the same string. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([k, item]) => `${JSON.stringify(k)}:${canonical(item)}`).join(',')}}`;
}
