import { SimplePool, type NostrEvent } from 'nostr-tools'
import { Observable } from 'rxjs'
import type { NostrPool } from 'applesauce-signers'
import { graph } from '../graph'
import { saveEventToCache, bulkSaveEventsToCache } from './cache'
import { getSearchRelays, getSearchOnlyRelays, addDiscoveredRelays, fetchRelayDirectory, sanitizeSearchQuery, setOnDiscoveredChange } from './search-relays'

const HEX_FIELDS = new Set(['ids', 'authors', '#e', '#p', '#a', '#d'])

function isHex(s: string): boolean {
  return s.length % 2 === 0 && /^[0-9a-f]+$/i.test(s)
}

function sanitizeFilters(filters: any | any[]): any[] {
  const list = Array.isArray(filters) ? filters : [filters]
  return list.map((f: any) => {
    const clean: any = { ...f }
    for (const key of HEX_FIELDS) {
      if (Array.isArray(clean[key])) {
        clean[key] = clean[key].filter((v: any) => typeof v === 'string' && isHex(v))
      }
    }
    return clean
  })
}

export const DEFAULT_RELAYS = [
  'wss://nos.lol',
  'wss://relay.damus.io',
  'wss://relay.snort.social',
  'wss://purplepag.es',
]

export const pool = new SimplePool()

export let activeRelays: string[] = [...DEFAULT_RELAYS]

// ── Deferred index writes ───────────────────────────────────────────────
// When the user is scrolling or a video is paused, events accumulate in
// pending batches instead of being written to IndexedDB. This prevents
// feed flicker from liveQuery re-renders during active viewing. Batches
// are flushed when the user settles on a video for SCROLL_SETTLE_MS.
let indexWritesDeferred = false
let pendingSubscriptionBatch: any[] = []
let pendingBackfillBatch: any[] = []
// Events can arrive from several relays or overlapping subscriptions. Nostr
// event IDs are immutable, so coalesce repeats in the current batch before
// they reach IndexedDB; the persistent cache remains the final dedupe guard.
const subscriptionBatchEventIds = new Set<string>()

export function setIndexWritesDeferred(deferred: boolean): void {
  if (indexWritesDeferred === deferred) return
  indexWritesDeferred = deferred
  // Background history backfill is pure extra work while the user is actively
  // scrolling — pause new pages so ingestion doesn't compete with the UI.
  pauseBackfill(deferred)
  if (!deferred) {
    void flushPendingIndexWrites()
  }
}

let backfillPaused = false
function pauseBackfill(paused: boolean): void {
  if (backfillPaused === paused) return
  backfillPaused = paused
  // Only notify an existing worker: calling getBackfillWorker() here could
  // resurrect one after cleanupPool() (e.g. a late deferred=false on unmount).
  if (!worker) return
  try {
    worker.postMessage({ type: 'setBackfillPaused', paused })
  } catch {
    // Worker may be tearing down; nothing else to do.
  }
}

export function flushIndexWrites(): void {
  if (pendingSubscriptionBatch.length > 0 || pendingBackfillBatch.length > 0) {
    void flushPendingIndexWrites()
  }
}

async function flushPendingIndexWrites(): Promise<void> {
  const subBatch = pendingSubscriptionBatch
  pendingSubscriptionBatch = []
  if (subBatch.length > 0) {
    const noRelay: any[] = []
    const byRelay = new Map<string, any[]>()
    for (const item of subBatch) {
      if (item.relay) {
        const relay = item.relay as string
        if (!byRelay.has(relay)) byRelay.set(relay, [])
        byRelay.get(relay)!.push(item.event ?? item)
      } else {
        noRelay.push(item.event ?? item)
      }
    }
    if (noRelay.length > 0) {
      await bulkSaveEventsToCache(noRelay, undefined, { trusted: true }).catch((err) =>
        console.warn(`[pool] Failed to cache deferred subscription batch (${noRelay.length} events):`, err)
      )
    }
    for (const [relay, events] of byRelay) {
      await bulkSaveEventsToCache(events, relay, { trusted: true }).catch((err) =>
        console.warn(`[pool] Failed to cache deferred subscription batch for ${relay} (${events.length} events):`, err)
      )
    }
  }

  const backBatch = pendingBackfillBatch
  pendingBackfillBatch = []
  if (backBatch.length > 0) {
    await processBackfillEvents(backBatch).catch((err) =>
      console.warn(`[pool] Failed to cache deferred backfill batch (${backBatch.length} events):`, err)
    )
  }
}

// ── Web Worker ───────────────────────────────────────────────────────────

let worker: Worker | null = null

function handleWorkerMessage(e: MessageEvent): void {
  const msg = e.data
  switch (msg.type) {
    case 'backfillEvents': {
      pushBackfillEvents((msg as any).events)
      break
    }
    case 'subscriptionEvent': {
      const event = (msg as any).event
      const relay = (msg as any).relay as string | undefined
      pushSubscriptionEvent(event, relay)
      break
    }
    case 'subscriptionEvents': {
      // Batched form of `subscriptionEvent` — one postMessage per burst
      // instead of one per relay event.
      const items = (msg as any).events as Array<{ event: any; relay?: string }>
      if (Array.isArray(items)) {
        for (const item of items) pushSubscriptionEvent(item.event, item.relay)
      }
      break
    }
    case 'backfillComplete':
      break
    case 'searchResults': {
      const cb = searchCallbacks.get(msg.id)
      if (cb) { console.log('[Pool] Search', msg.id, 'resolved with', msg.events?.length ?? 0, 'events'); cb.resolve(msg.events); searchCallbacks.delete(msg.id) }
      break
    }
    case 'searchError': {
      console.error('[Pool] Search', msg.id, 'failed:', msg.error)
      const cb = searchCallbacks.get(msg.id)
      if (cb) { cb.reject(new Error(msg.error)); searchCallbacks.delete(msg.id) }
      break
    }
    case 'getCacheStats': {
      void getCacheStats()
        .then((stats) => getBackfillWorker().postMessage({ type: 'cacheStatsResult', reqId: msg.reqId, ...stats }))
        .catch((err) => {
          console.warn('[Pool] getCacheStats failed:', err)
          getBackfillWorker().postMessage({ type: 'cacheStatsResult', reqId: msg.reqId, videoCount: 0, oldestTs: null })
        })
      break
    }
  }
}

function createBackfillWorker(): Worker {
  const w = new Worker(
    new URL('./backfill.worker.ts', import.meta.url),
    { type: 'module' }
  )
  w.addEventListener('message', handleWorkerMessage)
  return w
}

/** Returns the current backfill worker, creating one lazily if needed. */
export function getBackfillWorker(): Worker {
  let w = worker
  if (!w) {
    w = createBackfillWorker()
    w.postMessage({ type: 'setActiveRelays', relayUrls: activeRelays })
    w.postMessage({ type: 'setBackfillPaused', paused: backfillPaused })
    worker = w
  }
  return w
}

/** Terminate and discard the current worker. Safe to call multiple times. */
function terminateBackfillWorker(): void {
  if (!worker) return
  worker.postMessage({ type: 'cleanup' })
  worker.removeEventListener('message', handleWorkerMessage)
  worker.terminate()
  worker = null
}

// Lazily initialize on module load so existing call sites that use the worker
// before getBackfillWorker() is first called still work.
// Guard Worker constructor for test environments (jsdom/node).
if (typeof Worker !== 'undefined') {
  worker = createBackfillWorker()
}

// When new search-capable relays are discovered, update the worker's relay set
setOnDiscoveredChange(() => syncSearchRelaysToWorker())

// ── Backfill event batching ─────────────────────────────────────────────
// Batch accumulator for backfill events — coalesces rapid worker batches
// before flushing to bulkSaveEventsToCache, reducing IDB pressure.
const BACKFILL_FLUSH_SIZE = 20
const BACKFILL_FLUSH_DELAY = 50
let backfillBuffer: any[] = []
let backfillFlushTimer: ReturnType<typeof setTimeout> | null = null

function flushBackfillBuffer(): void {
  backfillFlushTimer = null
  const batch = backfillBuffer
  backfillBuffer = []
  if (batch.length === 0) return

  if (indexWritesDeferred) {
    pendingBackfillBatch.push(...batch)
    return
  }

  void processBackfillEvents(batch).catch((err) =>
    console.warn(`[pool] Failed to cache backfill buffer (${batch.length} events):`, err)
  )
}

function pushBackfillEvents(events: any[]): void {
  backfillBuffer.push(...events)
  if (!backfillFlushTimer) {
    backfillFlushTimer = setTimeout(flushBackfillBuffer, BACKFILL_FLUSH_DELAY)
  }
}

async function processBackfillEvents(events: any[]) {
  for (let i = 0; i < events.length; i += BACKFILL_FLUSH_SIZE) {
    const batch = events.slice(i, i + BACKFILL_FLUSH_SIZE)
    await bulkSaveEventsToCache(batch, undefined, { trusted: true }).catch((err) =>
      console.warn(`[pool] Failed to cache backfill batch:`, err)
    )
    if (i + BACKFILL_FLUSH_SIZE < events.length) {
      await new Promise((r) => setTimeout(r, 0))
    }
  }
}

// Batch accumulator for real-time subscription events — collects events and
// flushes them via bulkSaveEventsToCache, avoiding per-event IDB transactions.
const SUBSCRIPTION_FLUSH_INTERVAL = 500
const SUBSCRIPTION_FLUSH_MAX = 50
let subscriptionBatch: any[] = []
let subscriptionFlushTimer: ReturnType<typeof setTimeout> | null = null

function flushSubscriptionBatch(): void {
  subscriptionFlushTimer = null
  const batch = subscriptionBatch
  subscriptionBatch = []
  subscriptionBatchEventIds.clear()
  if (batch.length === 0) return

  if (indexWritesDeferred) {
    pendingSubscriptionBatch.push(...batch)
    return
  }

  // Group events by relay for bulkSaveEventsToCache, or batch without relay.
  const noRelay: any[] = []
  const byRelay = new Map<string, any[]>()
  for (const item of batch) {
    if (item.relay) {
      const relay = item.relay as string
      if (!byRelay.has(relay)) byRelay.set(relay, [])
      byRelay.get(relay)!.push(item.event)
    } else {
      noRelay.push(item.event ?? item)
    }
  }
  if (noRelay.length > 0) {
    void bulkSaveEventsToCache(noRelay, undefined, { trusted: true }).catch((err) =>
      console.warn(`[pool] Failed to cache subscription batch (${noRelay.length} events):`, err)
    )
  }
  for (const [relay, events] of byRelay) {
    void bulkSaveEventsToCache(events, relay, { trusted: true }).catch((err) =>
      console.warn(`[pool] Failed to cache subscription batch for ${relay} (${events.length} events):`, err)
    )
  }
}

function pushSubscriptionEvent(event: any, relay?: string): void {
  if (event?.id) {
    if (subscriptionBatchEventIds.has(event.id)) return
    subscriptionBatchEventIds.add(event.id)
  }
  subscriptionBatch.push(relay ? { event, relay } : event)
  if (subscriptionBatch.length >= SUBSCRIPTION_FLUSH_MAX) {
    if (subscriptionFlushTimer) {
      clearTimeout(subscriptionFlushTimer)
      subscriptionFlushTimer = null
    }
    flushSubscriptionBatch()
  } else if (!subscriptionFlushTimer) {
    subscriptionFlushTimer = setTimeout(flushSubscriptionBatch, SUBSCRIPTION_FLUSH_INTERVAL)
  }
}



export const setActiveRelays = (urls: string[]) => {
  const base = urls.length > 0 ? urls : [...DEFAULT_RELAYS]
  activeRelays = getSearchRelays(base)
  getBackfillWorker().postMessage({ type: 'setActiveRelays', relayUrls: activeRelays })
}

/** Re-sync the worker's relay set — call after new search-capable relays are discovered */
export function syncSearchRelaysToWorker(): void {
  const base = activeRelays.length > 0 ? activeRelays : [...DEFAULT_RELAYS]
  activeRelays = getSearchRelays(base)
  getBackfillWorker().postMessage({ type: 'setActiveRelays', relayUrls: activeRelays })
}

// ── Mock events (seed cache with local preview data) ─────────────────────
// Only loaded in development to provide instant demo content while relays connect.

const MOCK_EVENTS = import.meta.env.DEV
  ? [
      {
        kind: 21,
        id: 'deadbeef00000000000000000000000000000000000000000000000000000001',
        pubkey: '8459424242424242424242424242424242424242424242424242424242424242',
        created_at: Math.floor(Date.now() / 1000),
        content: 'The Neon Mascot loop, bundled locally so the feed has instant motion while relays connect.',
        tags: [
          ['title', 'The Neon Mascot'],
          ['published_at', Math.floor(Date.now() / 1000).toString()],
          ['alt', 'The Neon Mascot'],
          ['t', 'neon'],
          ['t', 'mascot'],
          ['t', 'scrollstr'],
          ['imeta', 'url /videos/The_Neon_Mascot_A_short_loop.mp4', 'm video/mp4'],
        ],
        sig: 'local-preview-sig',
      },
      {
        kind: 21,
        id: "deadbeef00000000000000000000000000000000000000000000000000000002",
        pubkey: "8459424242424242424242424242424242424242424242424242424242424242",
        created_at: Math.floor(Date.now() / 1000) - 3600,
        content: "Exploring the vibrant neon streets of Melbourne at night! #melbourne #nightwalk #nostr",
        tags: [
          ["title", "Melbourne Neon Nights"],
          ["published_at", (Math.floor(Date.now() / 1000) - 3600).toString()],
          ["alt", "Melbourne Neon Nights"],
          ["t", "melbourne"],
          ["t", "nightwalk"],
          ["t", "nostr"],
          ["imeta", "url https://assets.mixkit.co/videos/preview/mixkit-girl-in-neon-lit-city-street-at-night-42218-large.mp4", "m video/mp4", "image https://images.unsplash.com/photo-1518770660439-4636190af475?w=500"]
        ],
        sig: "mock-sig-1"
      },
      {
        kind: 21,
        id: "deadbeef00000000000000000000000000000000000000000000000000000003",
        pubkey: "9283928392839283928392839283928392839283928392839283928392839283",
        created_at: Math.floor(Date.now() / 1000) - 7200,
        content: "Beautiful yellow flowers swaying in the gentle spring breeze. #nature #flowers #peaceful",
        tags: [
          ["title", "Spring Flowers"],
          ["published_at", (Math.floor(Date.now() / 1000) - 7200).toString()],
          ["alt", "Spring Flowers"],
          ["t", "nature"],
          ["t", "flowers"],
          ["t", "peaceful"],
          ["imeta", "url https://assets.mixkit.co/videos/preview/mixkit-tree-with-yellow-flowers-42330-large.mp4", "m video/mp4", "image https://images.unsplash.com/photo-1490730141103-6cac27aaab94?w=500"]
        ],
        sig: "mock-sig-2"
      },
      {
        kind: 21,
        id: "deadbeef00000000000000000000000000000000000000000000000000000004",
        pubkey: "7362736273627362736273627362736273627362736273627362736273627362",
        created_at: Math.floor(Date.now() / 1000) - 10800,
        content: "Sleek dance moves under the colorful neon lights. #dance #neon #vibes",
        tags: [
          ["title", "Neon Dance Session"],
          ["published_at", (Math.floor(Date.now() / 1000) - 10800).toString()],
          ["alt", "Neon Dance Session"],
          ["t", "dance"],
          ["t", "neon"],
          ["t", "vibes"],
          ["imeta", "url https://assets.mixkit.co/videos/preview/mixkit-man-dancing-under-neon-lights-42223-large.mp4", "m video/mp4", "image https://images.unsplash.com/photo-1508700115892-45ecd05ae2ad?w=500"]
        ],
        sig: "mock-sig-3"
      }
    ]
  : []

queueMicrotask(() => {
  MOCK_EVENTS.forEach((ev) => {
    saveEventToCache(ev as any).catch(() => {})
  })
})

// ── Subscription concurrency manager ────────────────────────────────────
// Limits concurrent subscriptions to avoid "too many requests" from relays.
// Supports priority levels to prevent important subscriptions from starving.

const MAX_CONCURRENT_SUBS = 6
const MAX_QUEUE_SIZE = 50
type SubPriority = 'high' | 'normal' | 'low'
const subMetadata = new Map<string, 'queued' | 'active'>()
const subQueue: Array<{
  id: string
  relays: string[]
  filters: any[]
  priority: SubPriority
}> = []

function processQueue() {
  while (subQueue.length > 0 && subMetadata.size < MAX_CONCURRENT_SUBS) {
    // Find highest-priority item in queue
    let bestIdx = 0
    let bestPriority: SubPriority = 'low'
    for (let i = 0; i < subQueue.length; i++) {
      const p = subQueue[i].priority
      if (p === 'high') {
        bestIdx = i
        break
      }
      if (p === 'normal' && bestPriority === 'low') {
        bestIdx = i
        bestPriority = 'normal'
      }
    }

    const item = subQueue[bestIdx]
    // Skip if this sub was unsubscribed while queued
    if (!subMetadata.has(item.id)) {
      subQueue.splice(bestIdx, 1)
      continue
    }
    subQueue.splice(bestIdx, 1)
    subMetadata.set(item.id, 'active')
    getBackfillWorker().postMessage({ type: 'subscribe', id: item.id, relays: item.relays, filters: item.filters })
  }
}

// ── Subscriptions (proxied to worker with concurrency limit) ────────────

let subIdCounter = 0
const searchCallbacks = new Map<string, { resolve: (events: any[]) => void; reject: (err: any) => void; createdAt: number }>()

// Periodically purge search callbacks older than 30s to prevent leaks
const SEARCH_CALLBACK_TTL = 30000
let searchPurgeInterval: ReturnType<typeof setInterval> | null = null
function ensureSearchPurgeInterval(): void {
  if (searchPurgeInterval) return
  searchPurgeInterval = setInterval(() => {
    const now = Date.now()
    for (const [id, cb] of searchCallbacks) {
      if (now - cb.createdAt > SEARCH_CALLBACK_TTL) {
        cb.reject(new Error('Search timed out'))
        searchCallbacks.delete(id)
      }
    }
    if (searchCallbacks.size === 0) {
      clearInterval(searchPurgeInterval!)
      searchPurgeInterval = null
    }
  }, SEARCH_CALLBACK_TTL)
}

export function subscribeToRelays(
  relays: string[],
  filters: any | any[],
  priority: SubPriority = 'normal'
): () => void {
  const id = `sub_${++subIdCounter}`
  const filterList = Array.isArray(filters) ? filters : [filters]

  function doUnsubscribe() {
    const idx = subQueue.findIndex((item) => item.id === id)
    if (idx !== -1) {
      subQueue.splice(idx, 1)
      subMetadata.delete(id)
      return
    }
    if (subMetadata.get(id) === 'active') {
      subMetadata.delete(id)
      getBackfillWorker().postMessage({ type: 'unsubscribe', id })
      processQueue()
    }
  }

  if (subMetadata.size < MAX_CONCURRENT_SUBS) {
    subMetadata.set(id, 'active')
    getBackfillWorker().postMessage({ type: 'subscribe', id, relays, filters: filterList })
  } else if (subQueue.length < MAX_QUEUE_SIZE) {
    subMetadata.set(id, 'queued')
    subQueue.push({ id, relays, filters: filterList, priority })
  } else if (priority === 'high') {
    // Drop lowest-priority queued item to make room for high-priority sub
    let dropIdx = -1
    for (let i = subQueue.length - 1; i >= 0; i--) {
      if (subQueue[i].priority === 'low') {
        dropIdx = i
        break
      }
    }
    if (dropIdx === -1) {
      for (let i = subQueue.length - 1; i >= 0; i--) {
        if (subQueue[i].priority === 'normal') {
          dropIdx = i
          break
        }
      }
    }
    if (dropIdx >= 0) {
      const dropped = subQueue.splice(dropIdx, 1)[0]
      subMetadata.delete(dropped.id)
      console.warn(`[pool] Dropped low-priority sub ${dropped.id} for high-priority sub ${id}`)
      subMetadata.set(id, 'queued')
      subQueue.push({ id, relays, filters: filterList, priority })
    } else {
      console.warn(`[pool] Subscription queue full (${MAX_QUEUE_SIZE}), dropping high-priority sub ${id}`)
    }
  } else {
    console.warn(`[pool] Subscription queue full (${MAX_QUEUE_SIZE}), dropping sub ${id}`)
  }

  return doUnsubscribe
}

// ── Publishing & queries (stay on main thread for nip46) ─────────────────

export async function publishToRelays(relays: string[], event: any): Promise<void> {
  try {
    await Promise.any(pool.publish(relays, event))
  } catch (err) {
    console.warn('[pool] All relays rejected publish:', err)
    throw err
  }
}

export async function fetchFromRelays(relays: string[], filters: any | any[]): Promise<any[]> {
  const filterList = sanitizeFilters(filters)
  const results = await Promise.all(filterList.map((f) => pool.querySync(relays, f)))
  return results.flat()
}

export async function searchRelays(
  _relays: string[],
  query: string,
  options?: { kinds?: number[]; limit?: number; until?: number; signal?: AbortSignal }
): Promise<any[]> {
  const expandedRelays = getSearchOnlyRelays()
  if (expandedRelays.length === 0) {
    console.warn('[Pool] No search-capable relays available for query')
    return []
  }
  const safeQuery = sanitizeSearchQuery(query)
  if (!safeQuery) return Promise.resolve([])
  const id = `search_${++subIdCounter}`
  return new Promise<any[]>((resolve, reject) => {
    searchCallbacks.set(id, { resolve, reject, createdAt: Date.now() })
    ensureSearchPurgeInterval()
    getBackfillWorker().postMessage({
      type: 'search',
      id,
      relays: expandedRelays,
      query: safeQuery,
      kinds: options?.kinds,
      limit: options?.limit,
      until: options?.until,
    })

    if (options?.signal) {
      if (options.signal.aborted) {
        getBackfillWorker().postMessage({ type: 'abortSearch', id })
        searchCallbacks.delete(id)
        reject(new DOMException('Aborted', 'AbortError'))
        return
      }
      options.signal.addEventListener('abort', () => {
        getBackfillWorker().postMessage({ type: 'abortSearch', id })
        const cb = searchCallbacks.get(id)
        if (cb) {
          cb.reject(new DOMException('Aborted', 'AbortError'))
          searchCallbacks.delete(id)
        }
      }, { once: true })
    }
  })
}

/**
 * Prune the persisted graph cache directly on the main thread. The in-memory
 * graph must be flushed before calling so persistence is consistent.
 * Returns the list of node IDs removed from persistence.
 */
let prunePromise: Promise<string[]> | null = null

async function runPersistedPrune(flushFirst: boolean): Promise<string[]> {
  if (prunePromise) return prunePromise
  prunePromise = (async () => {
    if (flushFirst) await graph.flush()
    return prunePersistedCache()
  })()
  try {
    return await prunePromise
  } finally {
    prunePromise = null
  }
}

export async function runPruneCache(): Promise<string[]> {
  return runPersistedPrune(true)
}

/** Run persisted maintenance before graph.warm() hydrates obsolete nodes.
 *  Cheap count check first: a full scan/sort of the persisted store on every
 *  launch is a large main-thread stall that used to run concurrently with the
 *  initial relay load. Only pay for it when the store actually exceeds caps. */
export async function preparePersistedCache(): Promise<string[]> {
  if (graph.persistence.countNodes) {
    try {
      const [videos, events] = await Promise.all([
        graph.persistence.countNodes({ nodeTypes: ['video_shape'] }),
        graph.persistence.countNodes({ nodeTypes: ['event'] }),
      ])
      if (videos <= PRUNE_MAX_VIDEOS && events <= PRUNE_MAX_EVENT_NODES) return []
    } catch {
      // Fall through to the conservative full prune.
    }
  }
  return runPersistedPrune(false)
}

// ── Main-thread cache management (persisted graph) ──────────────────────

const VIDEO_KINDS = new Set([1, 21, 22, 34236])
const PRUNE_MAX_VIDEOS = 25000
const PRUNE_MAX_EVENT_NODES = 75000

async function queryPersistedNodesByType(type: string): Promise<any[]> {
  const nodes = await graph.persistence.queryNodes?.({ nodeTypes: [type] })
  if (nodes) return nodes
  const ids = await graph.persistence.allNodeIds()
  const all = await graph.persistence.getNodes(ids)
  return all.filter(n => n.type === type)
}

/** Video count + oldest event timestamp across the persisted graph store. */
async function getCacheStats(): Promise<{ videoCount: number; oldestTs: number | null }> {
  const nodes = await queryPersistedNodesByType('event')
  let videoCount = 0
  let oldestTs: number | null = null
  for (const n of nodes) {
    const kind = n.data.kind as number | undefined
    if (kind && VIDEO_KINDS.has(kind)) videoCount++
    const ts = n.data.created_at as number | undefined
    if (ts && (oldestTs === null || ts < oldestTs)) oldestTs = ts
  }
  return { videoCount, oldestTs }
}

const REACTION_KINDS = new Set([7, 16, 9735, 1111])
const DELETE_BATCH_SIZE = 500

function rawNodeId(id: string): string {
  const colon = id.indexOf(':')
  return colon === -1 ? id : id.slice(colon + 1)
}

async function bulkDeleteInChunks(
  ids: string[],
  remove: (chunk: string[]) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < ids.length; i += DELETE_BATCH_SIZE) {
    await remove(ids.slice(i, i + DELETE_BATCH_SIZE))
  }
}

export async function prunePersistedCache(limits: { maxVideos?: number; maxEvents?: number } = {}): Promise<string[]> {
  const maxVideos = limits.maxVideos ?? PRUNE_MAX_VIDEOS
  const maxEvents = limits.maxEvents ?? PRUNE_MAX_EVENT_NODES
  const removeNodeIds = new Set<string>()
  const removeVectorIds = new Set<string>()

  const shapes = (await queryPersistedNodesByType('video_shape'))
    .sort((a: any, b: any) => (a.data.insertOrder ?? 0) - (b.data.insertOrder ?? 0))
  const excessShapes = Math.max(0, shapes.length - maxVideos)
  const prunedShapes = shapes.slice(0, excessShapes)
  const keptShapes = shapes.slice(excessShapes)
  const prunedVideoIds = new Set(prunedShapes.map(shape => rawNodeId(shape.id)))
  const keptVideoIds = new Set(keptShapes.map(shape => rawNodeId(shape.id)))
  const keptVideoUrls = new Set(
    keptShapes.map(shape => shape.data.videoUrl as string | undefined).filter((url): url is string => Boolean(url)),
  )

  for (const shape of prunedShapes) {
    const rawId = rawNodeId(shape.id)
    removeNodeIds.add(shape.id)
    removeNodeIds.add(`evt:${rawId}`)
    removeNodeIds.add(`sta:${rawId}`)
    removeNodeIds.add(`cnt:${rawId}`)
    removeVectorIds.add(rawId)
  }

  // Legacy rejection nodes are obsolete: current builds use a session Set.
  // This must run even when the video count is below its cap.
  for (const node of await queryPersistedNodesByType('rejection')) {
    removeNodeIds.add(node.id)
  }

  const events = await queryPersistedNodesByType('event')
  for (const node of events) {
    const kind = node.data.kind as number | undefined
    if (!kind || !REACTION_KINDS.has(kind)) continue
    const eTags = (node.data.eTags as string[]) ?? []
    if (eTags.some(id => prunedVideoIds.has(id)) || (eTags.length > 0 && !eTags.some(id => keptVideoIds.has(id)))) {
      removeNodeIds.add(node.id)
    }
  }

  // The global event bound is independent of video pruning. Prefer retaining
  // original events for kept shapes while evicting equally-old auxiliaries.
  const retainedEvents = events.filter(node => !removeNodeIds.has(node.id))
  if (retainedEvents.length > maxEvents) {
    retainedEvents
      .sort((a: any, b: any) => {
        const aOriginal = keptVideoIds.has(rawNodeId(a.id)) ? 1 : 0
        const bOriginal = keptVideoIds.has(rawNodeId(b.id)) ? 1 : 0
        return aOriginal - bOriginal || (a.updatedAt ?? 0) - (b.updatedAt ?? 0)
      })
      .slice(0, retainedEvents.length - maxEvents)
      .forEach(node => removeNodeIds.add(node.id))
  }

  for (const node of await queryPersistedNodesByType('media')) {
    const url = (node.data.url as string | undefined) ?? rawNodeId(node.id)
    if (!keptVideoUrls.has(url)) removeNodeIds.add(node.id)
  }
  for (const node of await queryPersistedNodesByType('user_state')) {
    if (!keptVideoIds.has(rawNodeId(node.id))) removeNodeIds.add(node.id)
  }
  for (const node of await queryPersistedNodesByType('counter')) {
    if (!keptVideoIds.has(rawNodeId(node.id))) removeNodeIds.add(node.id)
  }

  const retainedPubkeys = new Set<string>()
  for (const shape of keptShapes) {
    if (shape.data.pubkey) retainedPubkeys.add(shape.data.pubkey as string)
  }
  for (const node of retainedEvents) {
    if (!removeNodeIds.has(node.id) && node.data.pubkey) retainedPubkeys.add(node.data.pubkey as string)
  }
  for (const node of await queryPersistedNodesByType('profile')) {
    const pubkey = (node.data.pubkey as string | undefined) ?? rawNodeId(node.id)
    if (!retainedPubkeys.has(pubkey)) removeNodeIds.add(node.id)
  }

  // Direct persistence deletion bypasses PolyGraph's ownership cleanup, so
  // remove every edge attached to either a canonical node id or the raw ids
  // used by older HAS_MEDIA/AUTHORED_BY edges.
  const removedAliases = new Set<string>()
  for (const id of removeNodeIds) {
    removedAliases.add(id)
    removedAliases.add(rawNodeId(id))
  }
  const edges = await graph.persistence.getAllEdges()
  const edgeIds = edges
    .filter(edge => removedAliases.has(edge.source) || removedAliases.has(edge.target))
    .map(edge => edge.id)

  const nodeIds = [...removeNodeIds]
  await bulkDeleteInChunks(edgeIds, chunk => graph.persistence.bulkDeleteEdges(chunk))
  await bulkDeleteInChunks(nodeIds, chunk => graph.persistence.bulkDeleteNodes(chunk))
  await bulkDeleteInChunks([...removeVectorIds], async chunk => {
    graph.vectors.removeMany(chunk)
    await Promise.all(chunk.map(id => graph.persistence.deleteVector(id)))
  })

  return nodeIds
}

/**
 * Cosine vector similarity search across the persisted graph store, via
 * Polypack's in-memory vector index (`ScrollstrGraph` hydrates it with every
 * persisted vector on `warm()`, and installs a cross-space-safe distance
 * function so mismatched embedding dimensions score as unrelated instead of
 * throwing).
 * @param queryVec - the query vector to search with
 * @param topK - number of results to return
 * @param threshold - minimum similarity score
 */
export async function runVectorSearch(
  queryVec: number[],
  topK = 10,
  threshold = 0.3
): Promise<Array<{ id: string; score: number }>> {
  return graph.vectors.query(queryVec, topK, threshold)
}

/** Clean up all pool resources — call on logout / unmount */
export function cleanupPool(): void {
  if (searchPurgeInterval) clearInterval(searchPurgeInterval)
  searchPurgeInterval = null
  terminateBackfillWorker()
  searchCallbacks.clear()
  pendingSubscriptionBatch = []
  pendingBackfillBatch = []
  backfillBuffer = []
  subscriptionBatch = []
  if (backfillFlushTimer) {
    clearTimeout(backfillFlushTimer)
    backfillFlushTimer = null
  }
  if (subscriptionFlushTimer) {
    clearTimeout(subscriptionFlushTimer)
    subscriptionFlushTimer = null
  }
  subMetadata.clear()
  subQueue.length = 0
}

export { addDiscoveredRelays, fetchRelayDirectory }

export const nostrPool: NostrPool = {
  async publish(relays, event) {
    const results = pool.publish(relays, event)
    await Promise.allSettled(results)
  },
  subscription: (relays, filters) =>
    new Observable<NostrEvent>((subscriber) => {
      const requests = relays.flatMap((url) =>
        filters.map((filter) => ({ url, filter: filter as import('nostr-tools').Filter }))
      )
      const sub = pool.subscribeMap(requests, {
        onevent: (event) => subscriber.next(event),
      })
      return () => sub.close()
    }),
}
