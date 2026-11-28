import { useEffect, useMemo, useRef, useState } from 'react'
import type { VideoItemData } from './VideoFeedItem'
import { markVideosSeen, getSeenVideoIds } from '../../nostr/cache'

const FEED_STATE_KEY = 'scrollstr-feed-state'
const SEEN_FLUSH_INTERVAL_MS = 5000

export interface SavedFeedState {
  videoId: string
  feedType: string
  filterTag: string | null
  filterUserPubkey?: string | null
}

export function readSavedFeedState(): SavedFeedState | null {
  try {
    const raw = localStorage.getItem(FEED_STATE_KEY)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

interface UseFeedPositionInput {
  initialVideoId: string | null
  feedType: string
  filterTag: string | null
  filterUserPubkey?: string | null
  videos: VideoItemData[]
  activeIndex: number
  setActiveIndex: (index: number) => void
}

interface UseFeedPositionOutput {
  deeplinkFailed: boolean
  deeplinkPending: boolean
  activeVideoIdRef: React.MutableRefObject<string | null>
}

function getMediaStackViewport(): HTMLElement | null {
  return document.querySelector('.media-stack-viewport') as HTMLElement | null
}

export function scrollToIndex(index: number, smooth = false) {
  const vp = getMediaStackViewport()
  if (!vp) return
  const height = vp.clientHeight
  vp.scrollTo({ top: index * height, behavior: 'instant' })
  vp.dispatchEvent(new Event('scroll'))
}

export function useFeedPosition(input: UseFeedPositionInput): UseFeedPositionOutput {
  const { initialVideoId, feedType, filterTag, filterUserPubkey, videos, activeIndex, setActiveIndex } = input

  const [deeplinkFailed, setDeeplinkFailed] = useState(false)
  const deeplinkFoundRef = useRef(false)
  const activeVideoIdRef = useRef<string | null>(null)
  const initialScrollDoneRef = useRef(false)
  const prevInitialVideoIdRef = useRef(initialVideoId)

  // Reset scroll guard when the deep link target changes mid-session
  // (e.g. user navigates from /?v=ID1 to /?v=ID2 without remounting VideoFeed).
  useEffect(() => {
    if (initialVideoId !== prevInitialVideoIdRef.current) {
      prevInitialVideoIdRef.current = initialVideoId
      initialScrollDoneRef.current = false
      deeplinkFoundRef.current = false
      setDeeplinkFailed(false)
    }
  }, [initialVideoId])

  // Track the active video ID so we can restore position when new events arrive
  useEffect(() => {
    const video = videos[activeIndex]
    if (video) {
      activeVideoIdRef.current = video.id
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIndex])

  const deeplinkPending = !!initialVideoId && !videos.some(v => v.id === initialVideoId)

  // Timeout for deep link failure
  useEffect(() => {
    if (!initialVideoId) return
    if (deeplinkFoundRef.current) return
    const timer = setTimeout(() => {
      if (!deeplinkFoundRef.current) {
        setDeeplinkFailed(true)
      }
    }, 10000)
    return () => clearTimeout(timer)
  }, [initialVideoId])

  // Mark deep link as found when video appears
  useEffect(() => {
    if (!initialVideoId) return
    if (videos.some(v => v.id === initialVideoId)) {
      deeplinkFoundRef.current = true
      setDeeplinkFailed(false)
    }
  }, [initialVideoId, videos])

  // Save feed position to localStorage on slide change (skip when deep link
  // is active). localStorage rather than sessionStorage so this survives a
  // real app restart, not just tab lifetime. The write is debounced to
  // avoid hammering localStorage while scrolling, but the *cleanup* of a
  // debounce effect only cancels the pending timer — it never fires it. So
  // on its own this would silently drop the position update whenever the
  // user navigates to another screen within the debounce window (e.g.
  // watching a video then immediately tapping the creator's avatar, well
  // under 1s), unmounting VideoFeed before the write ever lands. The
  // separate effect below tracks the latest pending state and guarantees
  // it's flushed on unmount / tab hide, not just after the debounce fires.
  const currentVideoId = videos[activeIndex]?.id
  const feedStateTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const pendingFeedStateRef = useRef<SavedFeedState | null>(null)

  useEffect(() => {
    // When a deep-link resolves (initialVideoId transitions from truthy to null),
    // immediately clear stale saved state so the wrong filterTag can't be restored.
    if (prevInitialVideoIdRef.current && !initialVideoId) {
      localStorage.removeItem(FEED_STATE_KEY)
    }
    prevInitialVideoIdRef.current = initialVideoId

    if (!currentVideoId || initialVideoId) return
    const state = { videoId: currentVideoId, feedType, filterTag, filterUserPubkey: filterUserPubkey ?? null }
    pendingFeedStateRef.current = state
    clearTimeout(feedStateTimer.current)
    feedStateTimer.current = setTimeout(() => {
      localStorage.setItem(FEED_STATE_KEY, JSON.stringify(state))
      pendingFeedStateRef.current = null
    }, 1000)
    return () => clearTimeout(feedStateTimer.current)
  }, [currentVideoId, feedType, filterTag, filterUserPubkey, initialVideoId])

  useEffect(() => {
    const flushFeedState = () => {
      if (!pendingFeedStateRef.current) return
      localStorage.setItem(FEED_STATE_KEY, JSON.stringify(pendingFeedStateRef.current))
      pendingFeedStateRef.current = null
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushFeedState()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('pagehide', flushFeedState)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('pagehide', flushFeedState)
      flushFeedState()
    }
  }, [])

  // ── "Seen" tracking ──
  // Mark videos as seen once they become active, batched and flushed
  // periodically (not per-video) so scrolling doesn't hammer the cache with
  // writes. Used below as a fallback resume position when the exact saved
  // video is no longer in the loaded window (pruned, or content changed).
  const pendingSeenRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    const video = videos[activeIndex]
    if (video) pendingSeenRef.current.add(video.id)
  }, [activeIndex, videos])

  useEffect(() => {
    const flush = () => {
      if (pendingSeenRef.current.size === 0) return
      const ids = [...pendingSeenRef.current]
      pendingSeenRef.current.clear()
      void markVideosSeen(ids)
    }
    const interval = setInterval(flush, SEEN_FLUSH_INTERVAL_MS)
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flush()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('pagehide', flush)
    return () => {
      clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('pagehide', flush)
      flush()
    }
  }, [])

  // Look up which of the currently-loaded videos are already seen, for the
  // fallback resume position below. Keyed on the loaded *ids* rather than the
  // `videos` array identity: during relay ingestion the feed array is
  // re-derived several times a second even when its contents are unchanged,
  // and re-running N cache lookups on every identity change was pure churn.
  const [seenIds, setSeenIds] = useState<Set<string> | null>(null)
  const videoIdsKey = useMemo(
    () => (videos.length > 0 ? videos.map(v => v.id).join(',') : ''),
    [videos]
  )
  useEffect(() => {
    if (!videoIdsKey) return
    let cancelled = false
    getSeenVideoIds(videoIdsKey.split(',')).then((ids) => {
      if (!cancelled) setSeenIds(ids)
    })
    return () => { cancelled = true }
  }, [videoIdsKey])

  // Compute initial scroll target and scroll on mount
  const initialTargetIndex = useMemo(() => {
    if (initialVideoId) {
      const idx = videos.findIndex(v => v.id === initialVideoId)
      return idx >= 0 ? idx : null
    }
    const saved = readSavedFeedState()
    const savedMatches = saved?.feedType === feedType
      && saved.filterTag === filterTag
      && (saved.filterUserPubkey ?? null) === (filterUserPubkey ?? null)
    if (saved?.videoId && savedMatches) {
      const idx = videos.findIndex(v => v.id === saved.videoId)
      if (idx >= 0) return idx
    }
    // Fallback: the exact saved video isn't in the loaded window anymore —
    // resume at the first not-yet-seen video instead of starting from 0.
    if (savedMatches && seenIds) {
      const idx = videos.findIndex(v => !seenIds.has(v.id))
      if (idx > 0) return idx
    }
    return null
  }, [videos, initialVideoId, feedType, filterTag, filterUserPubkey, seenIds])

  // Scroll to initial target on mount (deep link or session restore)
  useEffect(() => {
    if (initialScrollDoneRef.current) return
    if (videos.length === 0) return
    if (initialTargetIndex === null) return

    initialScrollDoneRef.current = true
    scrollToIndex(initialTargetIndex, true)
    setActiveIndex(initialTargetIndex)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videos.length, initialTargetIndex])

  // Note: no scroll correction is needed when the feed grows. useFeedVideos
  // maintains a session-stable, append-only order — new videos (live or
  // backfilled) are always appended after what's already showing, so an
  // already-visible item's index never changes underneath the user.

  return {
    deeplinkFailed,
    deeplinkPending,
    activeVideoIdRef,
  }
}
