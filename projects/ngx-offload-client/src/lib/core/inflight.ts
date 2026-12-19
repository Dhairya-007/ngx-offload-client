import { isTerminal, OffloadEvent, SAFE_METHODS, WorkerRequest } from './protocol';

export type Emit = (event: OffloadEvent) => void;

interface Group {
  readonly controller: AbortController;
  readonly listeners: Set<Emit>;
  /** Set until the first listener has joined, so a synchronous event is never lost. */
  start?: () => Promise<void>;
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
      for (const listener of [...group.listeners]) listener(event);
    };
    group.start = () => run(controller.signal, fanout).finally(() => this.forget(key, group));
    return group;
  }

  private forget(key: string | null, group: Group): void {
    if (key !== null && this.groups.get(key) === group) this.groups.delete(key);
  }
}

/**
 * The key two requests must agree on to share one response: everything that can change what comes
 * back. Only read-only methods qualify; anything else returns `null` and is never shared.
 */
export function dedupeKey(request: WorkerRequest): string | null {
  if (!SAFE_METHODS.includes(request.method)) return null;
  const headers = Object.keys(request.headers)
    .sort()
    .map((name) => `${name}: ${request.headers[name]}`)
    .join('\n');
  return [request.method, request.url, request.responseType, request.credentials, headers].join(
    '\n',
  );
}
