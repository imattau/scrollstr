import React, { useEffect, useRef, useState, useCallback, useLayoutEffect, useMemo } from 'react'
import { MediaStack } from 'react-media-stack'
import type { MediaItemData, MediaStackRef } from 'react-media-stack'
import { VideoItemData } from './VideoFeedItem'
import { useNostr } from '../../app/providers'
import { useUserRelayUrls } from '../../nostr/relays'
import { graph, useGraphQuery } from '../../graph'
import { useMuteList } from '../../nostr/useMuteList'
import { subscribeToRelays, setIndexWritesDeferred, flushIndexWrites } from '../../nostr/pool'
import { updateMediaStatus } from '../../nostr/cache'
import { useFeedVideos } from './useFeedVideos'
import { useFeedPosition, scrollToIndex, readSavedFeedState } from './useFeedPosition'
import { useFeedSubscriptions } from './useFeedSubscriptions'
import { loadSettings } from '../../db/local-preferences'
import { useProfile } from '../../nostr/profile'


import { useSearchParams, Link, useNavigate } from 'react-router-dom'
import { ArrowDown, Sparkles, AlertTriangle, SkipForward } from 'lucide-react'

interface VideoFeedProps {
  onActionTrigger: (actionType: string, videoId: string, creatorPubkey?: string, videoKind?: number) => void
  onVideoChange?: (video: VideoItemData) => void
  isMuted: boolean
}

export const VideoFeed = React.memo<VideoFeedProps>(({ onActionTrigger, onVideoChange, isMuted }) => {
  const { session } = useNostr()
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const filterTag = searchParams.get('tag')
  const initialVideoId = searchParams.get('v')
  const feedType = searchParams.get('feed') || 'explore'
  const filterUserPubkey = searchParams.get('user')
  const resumeVideoId = useMemo(() => {
    if (initialVideoId) return null
    const saved = readSavedFeedState()
    if (
      saved?.feedType === feedType &&
      saved.filterTag === filterTag &&
      (saved.filterUserPubkey ?? null) === (filterUserPubkey ?? null)
    ) return saved.videoId
    return null
  }, [initialVideoId, feedType, filterTag, filterUserPubkey])

  const [activeIndex, setActiveIndex] = useState(0)
  const mediaStackRef = useRef<MediaStackRef>(null)
  const activeIndexRef = useRef(activeIndex)
  useEffect(() => { activeIndexRef.current = activeIndex }, [activeIndex])

  // Defer index writes while scrolling — when activeIndex changes frequently,
  // events accumulate in a pending batch instead of being written to IndexedDB.
  // Once the index is stable for SCROLL_SETTLE_MS, pending events are flushed.
  // This prevents feed flicker and video resets during rapid scrolling.
  const prevScrollIdxRef = useRef(activeIndex)
  useEffect(() => {
    if (prevScrollIdxRef.current !== activeIndex) {
      prevScrollIdxRef.current = activeIndex
      setIndexWritesDeferred(true)

      const timer = setTimeout(() => {
        setIndexWritesDeferred(false)
      }, 1500)

      return () => clearTimeout(timer)
    }
  }, [activeIndex])

  // Flush any pending index writes when the component unmounts
  useEffect(() => {
    return () => {
      setIndexWritesDeferred(false)
    }
  }, [])

  const [uiHidden, setUiHidden] = useState(false)
  const [refreshKey] = useState(0)

  const relayUrls = useUserRelayUrls(session?.pubkey)

  // Load settings once (not on every render) to avoid blocking on localStorage reads
  const settingsRef = useRef(loadSettings())
  useEffect(() => {
    settingsRef.current = loadSettings()
  }, [])

  // Reactively query the user's kind:3 contact list from Dexie cache
  const contactListEvent = useGraphQuery(
    () => {
      if (!session?.pubkey) return undefined
      const node = graph.byKindPubkey(3, session.pubkey)
      return (node?.data as any)?.event
    },
    [session?.pubkey],
    200,
    ['event'],
  )

  const followingPubkeys = useMemo(() => {
    if (!contactListEvent) return []
    return contactListEvent.tags.filter((t: any) => t[0] === 'p').map((t: any) => t[1])
  }, [contactListEvent])

  const { mutedPubkeys, mutedHashtags } = useMuteList(session?.pubkey)

  // Feed data: videos, filtering, sorting
  const { videos, feedKey, videosRef, trimOffset, prependOffset, earliestCreatedAt } = useFeedVideos({
    sessionPubkey: session?.pubkey,
    feedType,
    followingPubkeys,
    filterUserPubkey,
    mutedPubkeys,
    mutedHashtags,
    filterTag,
    refreshKey,
    deeplinkVideoId: initialVideoId,
    resumeVideoId,
    activeIndex,
  })

  // The active list's session-stable order is bounded (see MAX_STABLE_ORDER
  // in useFeedVideos) — once it trims stale entries from the front to cap
  // memory, every later index shifts. Shift activeIndex by the same amount
  // and jump the scroll position to match, so the same video stays in view
  // instead of the feed appearing to jump to a different video.
  const prevTrimOffsetRef = useRef(trimOffset)
  useEffect(() => {
    const delta = trimOffset - prevTrimOffsetRef.current
    prevTrimOffsetRef.current = trimOffset
    if (delta > 0) {
      setActiveIndex((idx) => {
        const next = Math.max(0, idx - delta)
        scrollToIndex(next)
        return next
      })
    }
  }, [trimOffset])

  // Mirror of the trim shift above, in the opposite direction: when scrolling
  // back near the start of the feed pulls in older history (see
  // useFeedSubscriptions' scroll-back fetch), those videos are prepended
  // ahead of everything already shown, pushing every later index forward.
  // Shift activeIndex to match so the same video stays in view instead of
  // the feed appearing to jump.
  const prevPrependOffsetRef = useRef(prependOffset)
  useEffect(() => {
    const delta = prependOffset - prevPrependOffsetRef.current
    prevPrependOffsetRef.current = prependOffset
    if (delta > 0) {
      setActiveIndex((idx) => {
        const next = idx + delta
        scrollToIndex(next)
        return next
      })
    }
  }, [prependOffset])

  // Feed position: deep link, sessionStorage, initial scroll position
  const {
    deeplinkFailed,
    deeplinkPending,
    activeVideoIdRef,
  } = useFeedPosition({
    initialVideoId,
    feedType,
    filterTag,
    filterUserPubkey,
    videos,
    activeIndex,
    setActiveIndex,
  })

  // Derive active video ID from the ref-tracked ID rather than stale activeIndex,
  // so the playing video stays active when new videos are prepended and indices shift.
  const activeVideoId = useMemo(() => {
    const id = activeVideoIdRef.current
    if (id && videos.some(v => v.id === id)) return id
    return videos[activeIndex]?.id
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videos, activeIndex])

  // Derive the effective active index from activeVideoId so isNearActive stays
  // consistent with isActive even when indices shift due to prepended videos.
  const activeIdxForNear = useMemo(
    () => videos.findIndex(v => v.id === activeVideoId),
    [videos, activeVideoId]
  )

  // Subscriptions: relays, backfills, load-more
  const oldestCreatedAt = videos[videos.length - 1]?.createdAt
  useFeedSubscriptions({
    relayUrls,
    sessionPubkey: session?.pubkey,
    feedType,
    followingPubkeys,
    filterUserPubkey,
    mutedPubkeys,
    activeIndex,
    videosLength: videos.length,
    oldestCreatedAt,
    earliestCreatedAt,
    refreshKey,
  })

  // Subscribe for the deeplink video if not already in the feed — needed because
  // the general feed subscription only covers the last 30 days, missing older events.
  useEffect(() => {
    if (!initialVideoId) return
    if (videos.some(v => v.id === initialVideoId)) return
    if (relayUrls.length === 0) return

    const unsub = subscribeToRelays(relayUrls, {
      kinds: [1, 21, 22, 34236],
      ids: [initialVideoId],
    })
    return () => unsub()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialVideoId, relayUrls])

  // Progressive comments & zaps subscription for videos near the viewport
  const lastSubscribedVideoIdsRef = useRef<string[]>([])
  useEffect(() => {
    if (videos.length === 0) return
    const activeVideo = videos[activeIndex]
    const nextVideo = videos[activeIndex + 1]
    if (!activeVideo) return

    const videoIdsToFetch = [activeVideo.id]
    if (nextVideo) {
      videoIdsToFetch.push(nextVideo.id)
    }

    const prev = lastSubscribedVideoIdsRef.current
    if (
      prev.length === videoIdsToFetch.length &&
      prev.every((id, i) => id === videoIdsToFetch[i])
    ) {
      return
    }
    lastSubscribedVideoIdsRef.current = videoIdsToFetch

    const unsub = subscribeToRelays(relayUrls, {
      kinds: [7, 16, 9735, 1111],
      '#e': videoIdsToFetch,
      // Bound historical reactions on popular videos — an unlimited `#e`
      // subscription can return thousands of events that all get verified,
      // stored and indexed on the UI thread.
      limit: 200,
    })

    return unsub
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIndex, feedKey, relayUrls])

  // New-events counter — videos now append at the *end* of the feed (see
  // useFeedVideos' stable append-only ordering), so "caught up" means being
  // at/near the last item, not the first.
  const [newEventsCount, setNewEventsCount] = useState(0)
  const seenVideoIdsRef = useRef<Set<string>>(new Set())

  useLayoutEffect(() => {
    if (videos.length === 0) return

    if (seenVideoIdsRef.current.size === 0) {
      seenVideoIdsRef.current = new Set(videos.map(v => v.id))
      return
    }

    if (activeIndexRef.current >= videos.length - 1) {
      seenVideoIdsRef.current = new Set(videos.map(v => v.id))
      setNewEventsCount(0)
      return
    }

    const unseen = videos.filter(v => !seenVideoIdsRef.current.has(v.id)).length
    if (unseen > 0) {
      setNewEventsCount(unseen)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videos.length])

  const scrollToNewest = useCallback(() => {
    flushIndexWrites()
    const currentVideos = videosRef.current
    if (currentVideos.length === 0) return
    mediaStackRef.current?.scrollTo('end')
    setActiveIndex(currentVideos.length - 1)
    setNewEventsCount(0)
    seenVideoIdsRef.current = new Set(currentVideos.map(v => v.id))
  }, [videosRef])

  const stopMediaStackGesture = useCallback((e: React.SyntheticEvent) => {
    e.stopPropagation()
  }, [])

  const handleActiveIndexChange = useCallback((index: number) => {
    setActiveIndex(index)
    const video = videosRef.current[index]
    if (onVideoChange && video) {
      onVideoChange(video)
    }
  }, [onVideoChange, videosRef])

  // Scroll to first video when the Home nav button is clicked while already at /
  useEffect(() => {
    const handler = () => {
      scrollToIndex(0)
      setActiveIndex(0)
    }
    window.addEventListener('scrollstr:home', handler)
    return () => window.removeEventListener('scrollstr:home', handler)
  }, [])

  // Jump to start when navigating home (tag, user filter, or deep-link cleared from URL)
  const prevFilterTag = useRef(filterTag)
  const prevInitialVideoId = useRef(initialVideoId)
  const prevFilterUserPubkey = useRef(filterUserPubkey)
  useEffect(() => {
    const shouldReset =
      (prevFilterTag.current && !filterTag) ||
      (prevInitialVideoId.current && !initialVideoId) ||
      (prevFilterUserPubkey.current !== filterUserPubkey)

    prevFilterTag.current = filterTag
    prevInitialVideoId.current = initialVideoId
    prevFilterUserPubkey.current = filterUserPubkey

    if (shouldReset) {
      scrollToIndex(0)
      setActiveIndex(0)
    }
  }, [filterTag, initialVideoId, filterUserPubkey])

  // Fetch profile for active video — triggers kind:0 relay subscription which
  // updates videoShapes with authorName/authorPicture, flowing into mediaItems.
  const activeVideo = videos[activeIndex]
  useProfile(activeVideo?.creator.pubkey || '')

  // Display name for the single-author feed header
  const filterUserProfile = useProfile(filterUserPubkey || '')
  const filterUserName = filterUserProfile.displayName || filterUserProfile.name || filterUserPubkey?.slice(0, 8) || ''

  // react-media-stack reports media failures through its internal overlay, but
  // does not expose an error callback. Capture the native video error here so
  // a permanently unavailable URL is remembered and filtered on later loads.
  const handleMediaError = useCallback((event: React.SyntheticEvent<HTMLDivElement>) => {
    const target = event.target
    if (!(target instanceof HTMLVideoElement)) return
    const url = target.dataset.mediaSrc || target.currentSrc || target.src
    if (url) void updateMediaStatus(url, 'failed')
  }, [])

  // Derive active video for error overlay
  const activeVideoError = useMemo(() => {
    if (!activeVideo) return null
    const s = activeVideo.mediaStatus
    if (s === 'failed') return { title: 'Failed to load', message: 'This video could not be loaded from the server.' }
    if (s === 'too_large') return { title: 'Video too large', message: 'This video exceeds the maximum file size.' }
    if (s === 'unsupported') return { title: 'Unsupported format', message: 'Your browser does not support this video format.' }
    return null
  }, [activeVideo])

  // Map videos to MediaItemData
  const mediaItems: MediaItemData[] = useMemo(
    () => videos.map(v => ({
      id: v.id,
      type: 'video' as const,
      src: v.url,
      poster: v.poster,
      title: v.title,
      description: v.description,
      badge: v.contentWarning,
      authorName: v.creator.name,
      authorAvatarUrl: v.creator.picture,
      authorVerified: v.creator.isVerified,
      nsfw: !!(settingsRef.current.nsfwBlur && (v.contentWarning || settingsRef.current.nsfwPubkeys?.includes(v.creator.pubkey))),
      customData: v,
    })),
    [videos]
  )

  if (videos.length === 0) {
    return (
      <div className="flex h-dvh w-full items-center justify-center bg-[#09090b] text-[#a1a1aa] md:h-full px-8 text-center">
        {feedType === 'following' ? (
          <div className="space-y-2">
            <p className="text-[14px] font-semibold text-[#f7f7f8]">No videos from followed creators.</p>
            <p className="text-[12px] text-[#71717a]">Try following more accounts or switch to Explore feed!</p>
          </div>
        ) : feedType === 'user' && filterUserPubkey ? (
          <div className="space-y-3">
            <p className="text-[14px] font-semibold text-[#f7f7f8]">No videos from this creator yet.</p>
            <button
              onClick={() => navigate(`/profile/${filterUserPubkey}`)}
              className="rounded-[16px] bg-[#8b5cf6] px-3 py-1.5 text-[12px] font-semibold text-white"
            >
              Back to profile
            </button>
          </div>
        ) : (
          <p className="text-[14px]">Connecting to relays and loading videos...</p>
        )}
      </div>
    )
  }

  if (deeplinkPending) {
    return (
      <div className="flex h-dvh w-full items-center justify-center bg-[#09090b] md:h-full">
        <div className="flex flex-col items-center gap-3">
          {deeplinkFailed ? (
            <>
              <p className="text-[14px] text-[#a1a1aa]">Video not found</p>
              <p className="text-[12px] text-[#71717a]">The video could not be loaded from relays.</p>
            </>
          ) : (
            <>
              <div className="size-8 animate-spin rounded-full border-2 border-[#27272a] border-t-[#8b5cf6]" />
              <p className="text-[14px] text-[#a1a1aa]">Finding video...</p>
            </>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="w-full h-full relative overflow-hidden" onErrorCapture={handleMediaError}>
      {/* Feed type toggles — positioned inline with MediaStack overlay */}
      <div className="absolute top-0 left-0 right-0 z-40 pointer-events-auto">
        <div
          className="flex gap-1.5 px-4"
          style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 12px)' }}
        >
          {feedType === 'user' && filterUserPubkey ? (
            <button
              onClick={() => navigate(`/profile/${filterUserPubkey}`)}
              className="flex items-center gap-1 rounded-[16px] bg-purple-500 px-3 py-1.5 text-[11px] font-semibold text-white whitespace-nowrap"
            >
              ← @{filterUserName}'s videos
            </button>
          ) : (
            <>
              <Link
                to={`/?feed=following${filterTag ? `&tag=${encodeURIComponent(filterTag)}` : ''}`}
                className={`rounded-[16px] px-3 py-1.5 text-[11px] font-semibold transition-colors whitespace-nowrap ${
                  feedType === 'following'
                    ? 'bg-purple-500 text-white'
                    : 'bg-black/40 text-neutral-300 backdrop-blur-sm border border-white/10 hover:bg-black/60'
                }`}
              >
                Following
              </Link>
              <Link
                to={`/?feed=explore${filterTag ? `&tag=${encodeURIComponent(filterTag)}` : ''}`}
                className={`rounded-[16px] px-3 py-1.5 text-[11px] font-semibold transition-colors whitespace-nowrap ${
                  feedType === 'explore'
                    ? 'bg-purple-500 text-white'
                    : 'bg-black/40 text-neutral-300 backdrop-blur-sm border border-white/10 hover:bg-black/60'
                }`}
              >
                Explore
              </Link>
            </>
          )}
        </div>
      </div>

      <MediaStack
        ref={mediaStackRef}
        items={mediaItems}
        cacheStrategy="stream"
        preFetchAhead={0}
        preFetchBehind={0}
        direction="vertical"
        autoPlay
        muted={isMuted}
        loop={!settingsRef.current.autoScroll}
        hideScrollbar
        showNavArrows={false}
        showProgressBar
        showMuteButton={false}
        showSidebarActions
        showMetaInfo
        autoRotateLandscape={settingsRef.current.autoRotateLandscape}
        showDevHud={false}
        onActiveIndexChange={handleActiveIndexChange}
        onLikeClick={(item) => {
          const v = item.customData as VideoItemData
          onActionTrigger('like', v.id, v.creator.pubkey, v.kind)
        }}
        onCommentClick={(item) => {
          const v = item.customData as VideoItemData
          onActionTrigger('comment', v.id, v.creator.pubkey, v.kind)
        }}
        onShareClick={(item) => {
          const v = item.customData as VideoItemData
          onActionTrigger('share', v.id)
        }}
        onAuthorClick={(item: MediaItemData) => {
          const v = item.customData as VideoItemData
          navigate(`/profile/${v.creator.pubkey}`)
        }}

        renderLikeButton={(isActive, onClick) => {
          const v = videos[activeIndex] as VideoItemData | undefined
          return (
            <button
              type="button"
              className="media-stack-icon-btn rvf:pointer-events-auto"
              onMouseDown={stopMediaStackGesture}
              onTouchStart={stopMediaStackGesture}
              onClick={(e) => { e.stopPropagation(); onClick() }}
              aria-label="Like"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill={v?.hasLiked ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2">
                <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>
              </svg>
            </button>
          )
        }}
        renderCommentButton={(onClick) => {
          return (
            <button
              type="button"
              className="media-stack-icon-btn rvf:pointer-events-auto"
              onMouseDown={stopMediaStackGesture}
              onTouchStart={stopMediaStackGesture}
              onClick={(e) => { e.stopPropagation(); onClick() }}
              aria-label="Comment"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
              </svg>
            </button>
          )
        }}
        renderShareButton={(onClick) => {
          return (
            <button
              type="button"
              className="media-stack-icon-btn rvf:pointer-events-auto"
              onMouseDown={stopMediaStackGesture}
              onTouchStart={stopMediaStackGesture}
              onClick={(e) => { e.stopPropagation(); onClick() }}
              aria-label="Share"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/>
                <line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/>
              </svg>
            </button>
          )
        }}
        renderExtraActions={(item, index) => {
          const v = item.customData as VideoItemData
          return (
            <>
              <div className="media-stack-action-item">
                <button type="button" className="media-stack-icon-btn rvf:pointer-events-auto" aria-label="Boost"
                  onMouseDown={stopMediaStackGesture}
                  onTouchStart={stopMediaStackGesture}
                  onClick={(e) => { e.stopPropagation(); onActionTrigger('boost', v.id, v.creator.pubkey, v.kind) }}>
                  <svg width="20" height="20" viewBox="0 0 24 24" fill={v.hasBoosted ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2">
                    <path d="M17 1l4 4-4 4M7 23l-4-4 4-4M7 5l10 14"/>
                  </svg>
                </button>
                {v.boostsCount > 0 && <span className="media-stack-action-count">{v.boostsCount >= 1000 ? `${(v.boostsCount / 1000).toFixed(v.boostsCount % 1000 === 0 ? 0 : 1)}k` : v.boostsCount}</span>}
              </div>
              <div className="media-stack-action-item">
                <button type="button" className="media-stack-icon-btn rvf:pointer-events-auto" aria-label="Zap"
                  onMouseDown={stopMediaStackGesture}
                  onTouchStart={stopMediaStackGesture}
                  onClick={(e) => { e.stopPropagation(); onActionTrigger('zap', v.id, v.creator.pubkey, v.kind) }}>
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#f5b942" strokeWidth="2">
                    <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>
                  </svg>
                </button>
                {v.zapsCount > 0 && <span className="media-stack-action-count">{v.zapsCount >= 1000 ? `${(v.zapsCount / 1000).toFixed(v.zapsCount % 1000 === 0 ? 0 : 1)}k` : v.zapsCount}</span>}
              </div>
              <div className="media-stack-action-item">
                <button type="button" className="media-stack-icon-btn rvf:pointer-events-auto" aria-label={isMuted ? 'Unmute' : 'Mute'}
                  onMouseDown={stopMediaStackGesture}
                  onTouchStart={stopMediaStackGesture}
                  onClick={(e) => { e.stopPropagation(); onActionTrigger('mute', v.id) }}>
                  {isMuted ? (
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
                      <line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/>
                    </svg>
                  ) : (
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
                      <path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"/>
                    </svg>
                  )}
                </button>
              </div>
            </>
          )
        }}
      />

      {/* Error overlay for active video */}
      {activeVideoError && (
        <div className="absolute inset-0 z-50 flex flex-col items-center justify-center gap-3 bg-black/80 pointer-events-none">
          <AlertTriangle className="w-10 h-10 text-[#a1a1aa]" />
          <span className="text-[15px] font-semibold text-[#f7f7f8]">{activeVideoError.title}</span>
          <span className="text-[12px] text-[#a1a1aa] text-center px-8">{activeVideoError.message}</span>
          <span className="flex items-center gap-1 mt-1 text-[11px] text-[#71717a]">
            <SkipForward className="w-3 h-3" />
            Scroll past to continue
          </span>
        </div>
      )}

      {newEventsCount > 0 && activeIndex < videos.length - 1 && !uiHidden && (
        <button
          onClick={scrollToNewest}
          className="new-events-pill"
          title={`${newEventsCount} new video${newEventsCount === 1 ? '' : 's'} — tap to go to newest`}
        >
          <Sparkles className="w-3.5 h-3.5 flex-shrink-0" />
          <span>{newEventsCount} new</span>
          <ArrowDown className="w-3.5 h-3.5 flex-shrink-0" />
        </button>
      )}


    </div>
  )
})
