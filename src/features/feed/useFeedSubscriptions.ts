import { useEffect, useRef, useState } from 'react'
import { graph } from '../../graph'
import { subscribeToRelays, setActiveRelays } from '../../nostr/pool'
import { maybeResumeBackfill, maybeResumeProfileBackfill, maybeResumeFollowedVideoBackfill, maybeResumeFollowBackfill, maybeResumeUserVideoBackfill } from '../../nostr/cacheBackfill'

const PAGE_SIZE = 50
const LOAD_MORE_THRESHOLD = 5
const LOAD_OLDER_BACK_THRESHOLD = 5
const VIDEO_KINDS = [1, 21, 22, 34236]
const AUTHOR_FILTER_BATCH_SIZE = 20
const LIVE_VIDEO_WINDOW_SECONDS = 15 * 60
const COLD_VIDEO_WINDOW_SECONDS = 60 * 60 * 24 * 30

function authorScopedVideoFilters(pubkeys: string[], extra: Record<string, unknown>) {
  const filters = []
  for (let i = 0; i < pubkeys.length; i += AUTHOR_FILTER_BATCH_SIZE) {
    filters.push({
      kinds: VIDEO_KINDS,
      authors: pubkeys.slice(i, i + AUTHOR_FILTER_BATCH_SIZE),
      ...extra,
    })
  }
  return filters
}

interface UseFeedSubscriptionsInput {
  relayUrls: string[]
  sessionPubkey?: string
  feedType: string
  followingPubkeys: string[]
  filterUserPubkey?: string | null
  mutedPubkeys: Set<string>
  activeIndex: number
  videosLength: number
  oldestCreatedAt: number | undefined
  earliestCreatedAt: number | undefined
  refreshKey: number
}

export function useFeedSubscriptions(input: UseFeedSubscriptionsInput): void {
  const { relayUrls, sessionPubkey, feedType, followingPubkeys, filterUserPubkey, mutedPubkeys, activeIndex, videosLength, oldestCreatedAt, earliestCreatedAt, refreshKey } = input

  const [isFetchingOlder, setIsFetchingOlder] = useState(false)
  const lastOlderFetchAtRef = useRef(0)
  const [isFetchingOlderBack, setIsFetchingOlderBack] = useState(false)
  const lastOlderBackFetchAtRef = useRef(0)
  const initialBackfillsFiredRef = useRef(false)
  const prevRefreshKeyRef = useRef(refreshKey)

  // Reset backfill + subscription guards when refreshKey changes (manual refresh)
  useEffect(() => {
    if (refreshKey !== prevRefreshKeyRef.current) {
      prevRefreshKeyRef.current = refreshKey
      initialBackfillsFiredRef.current = false
    }
  }, [refreshKey])

  // Update pool relays when relayUrls resolves (only once per mount)
  useEffect(() => {
    if (relayUrls.length === 0) return
    console.log('[VideoFeed] Setting active relays:', relayUrls)
    setActiveRelays(relayUrls)
  }, [relayUrls])

  // Bootstrap user metadata from relays (once per session pubkey)
  useEffect(() => {
    if (!sessionPubkey) return
    if (initialBackfillsFiredRef.current) return

    let cancelled = false
    let unsub: (() => void) | undefined
    let timer: ReturnType<typeof setTimeout> | undefined

    async function bootstrapMetadata() {
      const cached = sessionPubkey ? [
        graph.byKindPubkey(0, sessionPubkey)?.data,
        graph.byKindPubkey(3, sessionPubkey)?.data,
        graph.byKindPubkey(10002, sessionPubkey)?.data,
      ] : [null, null, null]
      if (cancelled) return
      if (cached[0] && cached[1] && cached[2]) return

      const bootstrapRelays = [
        'wss://purplepag.es',
        'wss://relay.damus.io',
        'wss://nos.lol',
        'wss://relay.snort.social',
      ]
      console.log(`[VideoFeed] Fetching user metadata for ${sessionPubkey} over bootstrap relays`)
      timer = setTimeout(() => {
        unsub?.()
        unsub = undefined
      }, 1500)
      unsub = subscribeToRelays(bootstrapRelays, { kinds: [0, 3, 10002], authors: [sessionPubkey], limit: 3 })
    }

    void bootstrapMetadata()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
      unsub?.()
    }
  }, [sessionPubkey])

  // Backfill user-specific data once per signed-in session.
  useEffect(() => {
    if (!sessionPubkey || relayUrls.length === 0) return
    if (initialBackfillsFiredRef.current) return
    initialBackfillsFiredRef.current = true

    console.log('[VideoFeed] Firing follow & user-video backfills')
    maybeResumeFollowBackfill(relayUrls, [sessionPubkey])
    maybeResumeUserVideoBackfill(relayUrls, [sessionPubkey])
  }, [sessionPubkey, relayUrls, refreshKey])

  // General history is useful for guests too. The worker advances its
  // timestamp cursor batch by batch, so this continues through older 30-day
  // periods instead of stopping after the first small page of history.
  useEffect(() => {
    if (relayUrls.length === 0) return
    const timer = setTimeout(() => {
      void maybeResumeBackfill(relayUrls)
    }, 500)
    return () => clearTimeout(timer)
  }, [relayUrls, refreshKey])

  // Profile + followed-video backfills when followingPubkeys resolves
  useEffect(() => {
    if (followingPubkeys.length === 0 || relayUrls.length === 0) return

    const timer = setTimeout(() => {
      void maybeResumeProfileBackfill(relayUrls, followingPubkeys)
      void maybeResumeFollowedVideoBackfill(relayUrls, followingPubkeys, mutedPubkeys)
    }, 500)

    return () => clearTimeout(timer)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [followingPubkeys, relayUrls, refreshKey])

  // Backfill the single author's full video history when viewing their feed.
  useEffect(() => {
    if (feedType !== 'user' || !filterUserPubkey || relayUrls.length === 0) return
    const timer = setTimeout(() => {
      void maybeResumeUserVideoBackfill(relayUrls, [filterUserPubkey])
    }, 500)
    return () => clearTimeout(timer)
  }, [feedType, filterUserPubkey, relayUrls, refreshKey])

  // Feed subscription: fetch recent videos from relays into the cache.
  // The following feed must be author-scoped; otherwise it can only show
  // followed creators after some other view, such as Profile, has already
  // populated those authors' video shapes.
  useEffect(() => {
    if (relayUrls.length === 0) return
    if (feedType === 'following' && (!sessionPubkey || followingPubkeys.length === 0)) return
    if (feedType === 'user' && !filterUserPubkey) return

    // Once Polypack has feed data, only ask relays for the live tail. Historical
    // content is already local and is filled by the backfill/load-more paths.
    // A cold cache retains the wider window so a guest session still hydrates.
    const cacheIsWarm = feedType === 'following'
      ? followingPubkeys.some((pubkey) => graph.byPubkey(pubkey, 'video_shape').length > 0)
      : feedType === 'user'
        ? !!filterUserPubkey && graph.byPubkey(filterUserPubkey, 'video_shape').length > 0
        : graph.countOfType('video_shape') > 0
    const windowSeconds = cacheIsWarm ? LIVE_VIDEO_WINDOW_SECONDS : COLD_VIDEO_WINDOW_SECONDS
    console.log(`[VideoFeed] Fetching videos (${cacheIsWarm ? 'live tail' : 'cold-start window'})...`)
    const filters = feedType === 'following'
      ? authorScopedVideoFilters(followingPubkeys, {
          since: Math.floor(Date.now() / 1000) - windowSeconds,
          limit: PAGE_SIZE,
        })
      : feedType === 'user' && filterUserPubkey
        ? authorScopedVideoFilters([filterUserPubkey], {
            since: Math.floor(Date.now() / 1000) - windowSeconds,
            limit: PAGE_SIZE,
          })
        : [{
            kinds: VIDEO_KINDS,
            since: Math.floor(Date.now() / 1000) - windowSeconds,
            // Bounded so a cold cache doesn't ask every relay for its whole
            // 30-day window at once — the worker backfill fills history in
            // controlled pages instead.
            limit: PAGE_SIZE,
          }]
    const unsub = subscribeToRelays(relayUrls, filters, 'high')
    return () => { unsub() }
  }, [relayUrls, feedType, sessionPubkey, followingPubkeys, filterUserPubkey, refreshKey])

  // Load more older content when approaching the end of the feed
  useEffect(() => {
    if (videosLength === 0) return
    if (activeIndex < videosLength - 1 - LOAD_MORE_THRESHOLD) return
    if (isFetchingOlder) return

    if (!oldestCreatedAt) return

    const now = Date.now()
    if (now - lastOlderFetchAtRef.current < 1500) return
    lastOlderFetchAtRef.current = now
    setIsFetchingOlder(true)

    console.log(`Loading older videos before ${oldestCreatedAt}...`)
    const filters = feedType === 'following' && sessionPubkey
      ? authorScopedVideoFilters(followingPubkeys, {
          limit: PAGE_SIZE,
          until: oldestCreatedAt - 1,
        })
      : feedType === 'user' && filterUserPubkey
        ? authorScopedVideoFilters([filterUserPubkey], {
            limit: PAGE_SIZE,
            until: oldestCreatedAt - 1,
          })
        : [{
            kinds: VIDEO_KINDS,
            limit: PAGE_SIZE,
            until: oldestCreatedAt - 1,
          }]
    const unsub = subscribeToRelays(relayUrls, filters, 'low')
    const doneTimer = setTimeout(() => setIsFetchingOlder(false), 3000)

    return () => {
      unsub()
      clearTimeout(doneTimer)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIndex, videosLength, oldestCreatedAt, relayUrls, feedType, sessionPubkey, followingPubkeys, filterUserPubkey])

  // Load older content when scrolling back toward the start of the session's
  // stable order — mirrors the "load more" effect above, but fetches history
  // from *before* the oldest video currently loaded (across the whole list,
  // not just its current front) and gets prepended rather than appended (see
  // useFeedVideos' useStableFeedOrder). Without this, scrolling back past the
  // first video ever shown this session just hits a wall.
  useEffect(() => {
    if (videosLength === 0) return
    if (activeIndex > LOAD_OLDER_BACK_THRESHOLD) return
    if (isFetchingOlderBack) return

    if (!earliestCreatedAt) return

    const now = Date.now()
    if (now - lastOlderBackFetchAtRef.current < 1500) return
    lastOlderBackFetchAtRef.current = now
    setIsFetchingOlderBack(true)

    console.log(`Loading older videos (scroll-back) before ${earliestCreatedAt}...`)
    const filters = feedType === 'following' && sessionPubkey
      ? authorScopedVideoFilters(followingPubkeys, {
          limit: PAGE_SIZE,
          until: earliestCreatedAt - 1,
        })
      : feedType === 'user' && filterUserPubkey
        ? authorScopedVideoFilters([filterUserPubkey], {
            limit: PAGE_SIZE,
            until: earliestCreatedAt - 1,
          })
        : [{
            kinds: VIDEO_KINDS,
            limit: PAGE_SIZE,
            until: earliestCreatedAt - 1,
          }]
    const unsub = subscribeToRelays(relayUrls, filters, 'low')
    const doneTimer = setTimeout(() => setIsFetchingOlderBack(false), 3000)

    return () => {
      unsub()
      clearTimeout(doneTimer)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIndex, videosLength, earliestCreatedAt, relayUrls, feedType, sessionPubkey, followingPubkeys, filterUserPubkey])
}
