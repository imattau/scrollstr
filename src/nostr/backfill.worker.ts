import { SimplePool, type Filter, verifyEvent } from 'nostr-tools'

const MAX_VIDEOS = 25000
const VIDEO_KINDS = new Set([1, 21, 22, 34236])

interface CacheStats {
  videoCount: number
  oldestTs: number | null
}

let statsReqIdCounter = 0
const pendingCacheStats = new Map<number, (stats: CacheStats) => void>()

/** Ask the main thread for current cache stats (it owns the graph persistence). */
function requestCacheStats(): Promise<CacheStats> {
  return new Promise((resolve) => {
    const reqId = ++statsReqIdCounter
    pendingCacheStats.set(reqId, resolve)
    self.postMessage({ type: 'getCacheStats', reqId })
  })
}

type SubCloser = { close: (reason?: string) => void }

const pool = new SimplePool()
const subs = new Map<string, Array<{ close: (reason?: string) => void; relay: string }>>()
let isBackfillRunning = false
let isProfileBackfillRunning = false
let isFollowedVideoBackfillRunning = false
let activeRelays: string[] = []
const searchedIdsAborted = new Set<string>()

const BACKFILL_BATCH_SIZE = 100
const BATCH_DELAY_MS = 800
// Keep walking the timestamp cursor until the cache is full or relays return
// no older events. This replaces the old ~3,000-event ceiling and lets the
// enlarged cache extend naturally into older history.
const MAX_BATCHES = Math.ceil(MAX_VIDEOS / BACKFILL_BATCH_SIZE)

const PROFILE_BATCH_SIZE = 50
const PROFILE_BATCH_DELAY_MS = 300

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// Paused while the user is actively scrolling: background history backfill
// then stops fetching new pages, so it doesn't compete with the UI/relay load.
let backfillPaused = false
async function waitWhilePaused(): Promise<void> {
  while (backfillPaused) await delay(200)
}

const RECONNECT_RETRY_DELAYS_MS = [500, 1000, 2000, 4000]

function anyRelayReachable(relayUrls: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    if (relayUrls.length === 0) { resolve(false); return }
    let pending = relayUrls.length
    for (const url of relayUrls) {
      pool.ensureRelay(url).then(
        () => resolve(true),
        () => { if (--pending === 0) resolve(false) }
      )
    }
  })
}

async function queryRelaysWithRetry(
  relayUrls: string[],
  filter: Filter,
  label: string
): Promise<{ events: any[]; unreachable: boolean }> {
  for (let attempt = 0; ; attempt++) {
    if (await anyRelayReachable(relayUrls)) {
      const events = await pool.querySync(relayUrls, filter)
      return { events, unreachable: false }
    }
    if (attempt >= RECONNECT_RETRY_DELAYS_MS.length) {
      console.warn(`[Worker] ${label}: no relay reachable after ${attempt + 1} attempts, giving up for now.`)
      return { events: [], unreachable: true }
    }
    const backoff = RECONNECT_RETRY_DELAYS_MS[attempt]
    console.warn(`[Worker] ${label}: no relay reachable (attempt ${attempt + 1}/${RECONNECT_RETRY_DELAYS_MS.length + 1}), retrying in ${backoff}ms...`)
    await delay(backoff)
  }
}

function filterVerified(events: any[]): any[] {
  return events.filter((ev: any) => {
    if (ev.sig && !ev.sig.startsWith('mock-') && ev.sig !== 'local-preview-sig') {
      try { return verifyEvent(ev as any) } catch { return false }
    }
    return true
  })
}

async function fetchBatch(relayUrls: string[], until: number): Promise<{ events: any[]; unreachable: boolean }> {
  const { events, unreachable } = await queryRelaysWithRetry(
    relayUrls,
    { kinds: [1, 21, 22, 34236], limit: BACKFILL_BATCH_SIZE, until },
    'fetchBatch'
  )
  return { events: filterVerified(events), unreachable }
}

async function fetchProfileBatch(relayUrls: string[], pubkeys: string[]): Promise<{ events: any[]; unreachable: boolean }> {
  const { events, unreachable } = await queryRelaysWithRetry(
    relayUrls,
    { kinds: [0, 10002], authors: pubkeys },
    'fetchProfileBatch'
  )
  return { events: filterVerified(events), unreachable }
}

function queryWithTimeout(relays: string[], filter: any, timeoutMs: number): Promise<any[]> {
  return new Promise((resolve) => {
    const seen = new Set<string>()
    const allEvents: any[] = []
    let settled = 0
    let finished = false

    const subs = relays.map((relay) => {
      const sub = pool.subscribe([relay], filter as Filter, {
        onevent: (event) => {
          if (finished) return
          if (seen.has(event.id)) return
          seen.add(event.id)
          allEvents.push(event)
        },
        oneose: () => {
          settled++
          if (settled === relays.length && !finished) {
            finished = true
            resolve(allEvents)
          }
        },
      })
      return sub
    })

    const graceTimer = setTimeout(() => {
      if (!finished && allEvents.length > 0) {
        finished = true
        subs.forEach((s) => s.close())
        resolve(allEvents)
      }
    }, Math.min(timeoutMs, 2000))

    setTimeout(() => {
      if (!finished) {
        finished = true
        subs.forEach((s) => s.close())
        clearTimeout(graceTimer)
        resolve(allEvents)
      }
    }, timeoutMs)
  })
}

async function fetchFollowedVideoBatch(relayUrls: string[], pubkeys: string[], until: number): Promise<{ events: any[]; unreachable: boolean }> {
  const { events, unreachable } = await queryRelaysWithRetry(
    relayUrls,
    { kinds: [1, 21, 22, 34236], authors: pubkeys, limit: BACKFILL_BATCH_SIZE, until },
    'fetchFollowedVideoBatch'
  )
  return { events: filterVerified(events), unreachable }
}

async function handleStartProfileBackfill(relayUrls: string[], pubkeys: string[]) {
  if (isProfileBackfillRunning) return
  isProfileBackfillRunning = true

  const effective: string[] =
    relayUrls && relayUrls.length > 0 ? relayUrls : activeRelays

  console.log(`[Worker] Starting profile backfill for ${pubkeys.length} pubkeys over relays: ${effective.join(', ')}`)

  try {
    for (let i = 0; i < pubkeys.length; i += PROFILE_BATCH_SIZE) {
      await waitWhilePaused()
      const batch = pubkeys.slice(i, i + PROFILE_BATCH_SIZE)
      const { events, unreachable } = await fetchProfileBatch(effective, batch)
      if (unreachable) {
        console.warn(`[Worker] Profile batch starting at pubkey ${i}: no relay reachable after retries, skipping this batch.`)
      } else if (events.length > 0) {
        self.postMessage({ type: 'backfillEvents', events })
      }
      await delay(PROFILE_BATCH_DELAY_MS)
    }
  } catch (err) {
    console.error('[Worker] Unexpected error during profile backfill:', err)
  } finally {
    isProfileBackfillRunning = false
    console.log(`[Worker] Profile backfill complete. Processed ${pubkeys.length} pubkeys.`)
    self.postMessage({ type: 'profileBackfillComplete' })
  }
}

export async function handleStartBackfill(relayUrls: string[]) {
  if (isBackfillRunning) return
  isBackfillRunning = true

  const effective: string[] =
    relayUrls && relayUrls.length > 0 ? relayUrls : activeRelays

  console.log(`[Worker] Starting backfill over relays: ${effective.join(', ')}`)

  try {
    for (let batch = 0; batch < MAX_BATCHES; batch++) {
      await waitWhilePaused()
      const { videoCount: currentCount, oldestTs } = await requestCacheStats()
      const remaining = MAX_VIDEOS - currentCount
      if (remaining <= 0) {
        console.log(`[Worker] Cache is full (${currentCount}/${MAX_VIDEOS}). Stopping backfill.`)
        break
      }

      const until =
        oldestTs != null
          ? oldestTs - 1
          : Math.floor(Date.now() / 1000)

      console.log(
        `[Worker] Batch ${batch + 1}/${MAX_BATCHES} — ` +
          `fetching up to ${BACKFILL_BATCH_SIZE} events before ts ${until} ` +
          `(cache: ${currentCount}/${MAX_VIDEOS})`
      )

      const { events, unreachable } = await fetchBatch(effective, until)
      if (events.length === 0) {
        if (unreachable) {
          console.warn(
            `[Worker] Batch ${batch + 1}: no relay reachable after retries — stopping this backfill session ` +
            `(transient network issue, NOT history exhausted; will resume from the same cursor next session).`
          )
        } else {
          console.log('[Worker] Relay returned 0 events – history exhausted. Stopping backfill.')
        }
        break
      }

      console.log(`[Worker] Batch ${batch + 1} received ${events.length} events from relays.`)

      self.postMessage({ type: 'backfillEvents', events })

      await delay(BATCH_DELAY_MS)
    }
  } catch (err) {
    console.error('[Worker] Unexpected error during backfill:', err)
  } finally {
    isBackfillRunning = false
    const { videoCount: finalCount } = await requestCacheStats()
    console.log(`[Worker] Backfill complete. Cache now holds ${finalCount} video events.`)
    self.postMessage({ type: 'backfillComplete' })
  }
}

const FOLLOWED_PUBKEY_BATCH_SIZE = 20

async function handleStartFollowedVideoBackfill(relayUrls: string[], pubkeys: string[]) {
  if (isFollowedVideoBackfillRunning) return
  isFollowedVideoBackfillRunning = true

  const effective: string[] =
    relayUrls && relayUrls.length > 0 ? relayUrls : activeRelays

  console.log(`[Worker] Starting followed-video backfill for ${pubkeys.length} pubkeys over relays: ${effective.join(', ')}`)

  try {
    for (let i = 0; i < pubkeys.length; i += FOLLOWED_PUBKEY_BATCH_SIZE) {
      await waitWhilePaused()
      const { videoCount: currentCount } = await requestCacheStats()
      if (currentCount >= MAX_VIDEOS) {
        console.log(`[Worker] Cache is full (${currentCount}/${MAX_VIDEOS}). Stopping followed-video backfill.`)
        break
      }

      const batch = pubkeys.slice(i, i + FOLLOWED_PUBKEY_BATCH_SIZE)

      console.log(
        `[Worker] Followed-video group ${Math.floor(i / FOLLOWED_PUBKEY_BATCH_SIZE) + 1}/${Math.ceil(pubkeys.length / FOLLOWED_PUBKEY_BATCH_SIZE)} — ` +
          `fetching up to ${BACKFILL_BATCH_SIZE} events for ${batch.length} pubkeys ` +
          `(cache: ${currentCount}/${MAX_VIDEOS})`
      )

      const { events, unreachable } = await fetchFollowedVideoBatch(effective, batch, Math.floor(Date.now() / 1000))
      if (unreachable) {
        console.warn(`[Worker] Followed-video group ${Math.floor(i / FOLLOWED_PUBKEY_BATCH_SIZE) + 1}: no relay reachable after retries, skipping this group.`)
      } else if (events.length > 0) {
        console.log(`[Worker] Group received ${events.length} events from relays.`)
        self.postMessage({ type: 'backfillEvents', events })
      }

      await delay(200)
    }
  } catch (err) {
    console.error('[Worker] Unexpected error during followed-video backfill:', err)
  } finally {
    isFollowedVideoBackfillRunning = false
    console.log(`[Worker] Followed-video backfill complete.`)
    self.postMessage({ type: 'followedVideoBackfillComplete' })
  }
}

async function handleStartFollowBackfill(relayUrls: string[], pubkeys: string[]) {
  const effective: string[] =
    relayUrls && relayUrls.length > 0 ? relayUrls : activeRelays

  console.log(`[Worker] Starting follow backfill for ${pubkeys.length} pubkeys over relays: ${effective.join(', ')}`)

  try {
    await waitWhilePaused()
    const { events: raw, unreachable } = await queryRelaysWithRetry(
      effective,
      { kinds: [3], authors: pubkeys, limit: 50 },
      'Follow backfill'
    )
    if (unreachable) {
      console.warn('[Worker] Follow backfill: no relay reachable after retries, giving up for this pubkey set.')
    }
    const events = filterVerified(raw)
    if (events.length > 0) {
      console.log(`[Worker] Follow backfill received ${events.length} kind:3 events from relays.`)
      self.postMessage({ type: 'backfillEvents', events })
    }
  } catch (err) {
    console.warn('[Worker] Follow backfill error:', err)
  } finally {
    console.log(`[Worker] Follow backfill complete.`)
    self.postMessage({ type: 'followBackfillComplete' })
  }
}

async function handleStartUserVideoBackfill(relayUrls: string[], pubkeys: string[]) {
  const effective: string[] =
    relayUrls && relayUrls.length > 0 ? relayUrls : activeRelays

  console.log(`[Worker] Starting user-video backfill for ${pubkeys.length} pubkeys over relays: ${effective.join(', ')}`)

  try {
    await waitWhilePaused()
    const { events: raw, unreachable } = await queryRelaysWithRetry(
      effective,
      { kinds: [1, 21, 22, 34236], authors: pubkeys, limit: 100 },
      'User-video backfill'
    )
    if (unreachable) {
      console.warn('[Worker] User-video backfill: no relay reachable after retries, giving up for this pubkey set.')
    }
    const events = filterVerified(raw)
    if (events.length > 0) {
      console.log(`[Worker] User-video backfill received ${events.length} events from relays.`)
      self.postMessage({ type: 'backfillEvents', events })
    }
  } catch (err) {
    console.warn('[Worker] User-video backfill error:', err)
  } finally {
    console.log(`[Worker] User-video backfill complete.`)
    self.postMessage({ type: 'userVideoBackfillComplete' })
  }
}

const HEX_FIELDS = new Set(['ids', 'authors', '#e', '#p', '#a', '#d'])

function isHex(s: string): boolean {
  return s.length % 2 === 0 && /^[0-9a-f]+$/i.test(s)
}

function sanitizeFilters(filters: any[]): any[] {
  return filters.map((f: any) => {
    const clean: any = { ...f }
    for (const key of HEX_FIELDS) {
      if (Array.isArray(clean[key])) {
        clean[key] = clean[key].filter((v: any) => typeof v === 'string' && isHex(v))
      }
    }
    return clean
  })
}

const SUBSCRIPTION_BATCH_MAX = 25
const SUBSCRIPTION_BATCH_DELAY_MS = 50
const subFlushers = new Map<string, () => void>()

function handleSubscribe(id: string, relays: string[], rawFilters: any[]) {
  const filters = sanitizeFilters(rawFilters)
  if (filters.length === 0) return
  const entries: Array<{ close: (reason?: string) => void; relay: string }> = []

  // Coalesce bursts into a single postMessage rather than one per event —
  // live subscriptions can deliver hundreds of events per second, and each
  // cross-thread message is deserialized on the UI thread.
  let buffer: Array<{ event: any; relay: string }> = []
  let flushTimer: ReturnType<typeof setTimeout> | null = null
  const flush = () => {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    if (buffer.length === 0) return
    const events = buffer
    buffer = []
    self.postMessage({ type: 'subscriptionEvents', events })
  }
  const push = (event: any, relay: string) => {
    buffer.push({ event, relay })
    if (buffer.length >= SUBSCRIPTION_BATCH_MAX) {
      flush()
    } else if (!flushTimer) {
      flushTimer = setTimeout(flush, SUBSCRIPTION_BATCH_DELAY_MS)
    }
  }
  subFlushers.set(id, flush)

  for (const relay of relays) {
    for (const filter of filters) {
      const sub = pool.subscribe([relay], filter as Filter, {
        onevent: (event: any) => {
          if (event.sig && !event.sig.startsWith('mock-') && event.sig !== 'local-preview-sig') {
            try {
              if (!verifyEvent(event as any)) return
            } catch {
              return
            }
          }
          push(event, relay)
        },
      })
      entries.push({ close: (reason?: string) => sub.close(reason), relay })
    }
  }
  subs.set(id, entries)
}

function handleUnsubscribe(id: string) {
  subFlushers.get(id)?.()
  subFlushers.delete(id)
  const entries = subs.get(id)
  if (entries) {
    for (const e of entries) e.close()
    subs.delete(id)
  }
}

async function handleSearch(id: string, relays: string[], query: string, kinds?: number[], limit?: number, until?: number) {
  try {
    if (searchedIdsAborted.has(id)) return
    const filter: any = { search: query }
    if (kinds) filter.kinds = kinds
    if (limit) filter.limit = limit
    if (until) filter.until = until
    const events = await queryWithTimeout(relays, filter, 5000)
    if (searchedIdsAborted.has(id)) return
    self.postMessage({ type: 'searchResults', id, events })
  } catch (err: any) {
    if (searchedIdsAborted.has(id)) return
    self.postMessage({ type: 'searchError', id, error: err.message })
  } finally {
    searchedIdsAborted.delete(id)
  }
}

self.onmessage = (e: MessageEvent) => {
  const msg = e.data
  switch (msg.type) {
    case 'startBackfill':
      void handleStartBackfill(msg.relayUrls)
      break
    case 'startProfileBackfill':
      void handleStartProfileBackfill(msg.relayUrls, msg.pubkeys)
      break
    case 'startFollowedVideoBackfill':
      void handleStartFollowedVideoBackfill(msg.relayUrls, msg.pubkeys)
      break
    case 'startFollowBackfill':
      void handleStartFollowBackfill(msg.relayUrls, msg.pubkeys)
      break
    case 'startUserVideoBackfill':
      void handleStartUserVideoBackfill(msg.relayUrls, msg.pubkeys)
      break
    case 'subscribe':
      handleSubscribe(msg.id, msg.relays, msg.filters)
      break
    case 'unsubscribe':
      handleUnsubscribe(msg.id)
      break
    case 'setActiveRelays':
      activeRelays = msg.relayUrls
      break
    case 'setBackfillPaused':
      backfillPaused = msg.paused === true
      break
    case 'search':
      void handleSearch(msg.id, msg.relays, msg.query, msg.kinds, msg.limit, msg.until)
      break
    case 'abortSearch':
      searchedIdsAborted.add(msg.id)
      break
    case 'cacheStatsResult': {
      const resolveStats = pendingCacheStats.get(msg.reqId)
      if (resolveStats) {
        pendingCacheStats.delete(msg.reqId)
        resolveStats({ videoCount: msg.videoCount, oldestTs: msg.oldestTs })
      }
      break
    }
    case 'cleanup':
      for (const flush of subFlushers.values()) flush()
      subFlushers.clear()
      for (const [, entries] of subs) {
        for (const e of entries) e.close()
      }
      subs.clear()
      searchedIdsAborted.clear()
      pendingCacheStats.clear()
      pool.close([])
      break
  }
}
