/// <reference lib="webworker" />
/*
 * Worker entry point. Not compiled by ng-packagr: scripts/build-worker.mjs bundles it (with idb)
 * into offload-worker.source.ts, which the library starts from a Blob URL.
 */
import { executeRequest, ResponseCache } from '../core/execute-request';
import { dedupeKey, InflightRequests } from '../core/inflight';
import {
  InvalidateTarget,
  isTerminal,
  MainToWorker,
  OffloadEvent,
  WorkerRequest,
  WorkerToMain,
} from '../core/protocol';
import { openIdbCache } from './idb-cache';

let cachePromise: Promise<ResponseCache | null> = Promise.resolve(null);
const inflight = new InflightRequests();
/** Detaches one request id from its (possibly shared) network request. */
const detachers = new Map<number, () => void>();

addEventListener('message', (event: MessageEvent<MainToWorker>) => {
  const message = event.data;
  switch (message.type) {
    case 'CONFIGURE':
      cachePromise = openIdbCache(message.dbName, message.maxEntries);
      break;
    case 'REQUEST':
      handleRequest(message.id, message.request);
      break;
    case 'ABORT':
      detachers.get(message.id)?.();
      detachers.delete(message.id);
      break;
    case 'CLEAR':
      void handleCacheOp(message.id, (cache) => cache.clear());
      break;
    case 'INVALIDATE':
      void handleCacheOp(message.id, (cache) => invalidate(cache, message));
      break;
  }
});

function handleRequest(id: number, request: WorkerRequest): void {
  let finished = false;
  const detach = inflight.join(
    dedupeKey(request),
    async (signal, emit) => {
      const cache = await cachePromise;
      await executeRequest(request, cache, signal, emit);
    },
    (event) => {
      if (isTerminal(event)) {
        finished = true;
        detachers.delete(id);
      }
      reply(id, event);
    },
  );
  // The request can already be over if it failed before its first await.
  if (!finished) detachers.set(id, detach);
}

function invalidate(cache: ResponseCache, target: InvalidateTarget): Promise<void> {
  return 'key' in target ? cache.delete(target.key) : cache.deletePrefix(target.prefix);
}

async function handleCacheOp(
  id: number,
  op: (cache: ResponseCache) => Promise<void>,
): Promise<void> {
  try {
    const cache = await cachePromise;
    if (cache) await op(cache);
    reply(id, { type: 'CLEARED' });
  } catch (err) {
    reply(id, {
      type: 'ERROR',
      error: { message: err instanceof Error ? err.message : String(err) },
    });
  }
}

function reply(id: number, event: OffloadEvent): void {
  const message: WorkerToMain = { ...event, id };
  postMessage(message);
}
