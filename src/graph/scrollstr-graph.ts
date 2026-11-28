import { PolyGraph, cosineSimilarity } from '@0xx0lostcause0xx0/polypack'
import { BinaryStoreAdapter } from '@0xx0lostcause0xx0/polypack/persistence/opfs'
import type { PersistenceAdapter } from '@0xx0lostcause0xx0/polypack'
import type { PolyNode, NodeType } from './types'
import { BoundedVectorIndex } from './bounded-vector-index'

const DB_NAME = 'scrollstr-polypack'
// Shared LRU across every node type (events, profiles, reactions, zaps,
// video shapes, edges, ...). Keep it above Polypack's default working-set size
// to avoid frequent eviction of video_shape nodes under normal
// relay activity even when they were still on-screen.
const HOT_CACHE_MAX = 75000
export const VECTOR_WORKING_SET_MAX = 5000

let testPersistenceFactory: ((storeDir: string) => PersistenceAdapter) | null = null

/** Test-only hook: overrides the default persistence backend. */
export function setPersistenceFactory(factory: ((storeDir: string) => PersistenceAdapter) | null): void {
  testPersistenceFactory = factory
}

/** Production hook: allow the Tauri env to inject a custom adapter factory. */
let persistenceFactory: (() => PersistenceAdapter | Promise<PersistenceAdapter>) | null = (() =>
  Promise.resolve(new BinaryStoreAdapter({ storeDir: DB_NAME }))
)

export function setPersistenceFactoryAsync(factory: () => PersistenceAdapter | Promise<PersistenceAdapter>): void {
  persistenceFactory = factory
}

/**
 * The cache holds vectors from more than one embedding space (legacy event
 * vectors alongside semantic video embeddings), which never have comparable
 * dimensions. `cosineSimilarity` throws on a length mismatch, which would
 * abort a `VectorIndex.query()` scan partway through; score mismatched pairs
 * as unrelated instead so a mixed-dimension index can still be queried.
 */
function crossSpaceSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  return a.length === b.length ? cosineSimilarity(a, b) : -Infinity
}

export class ScrollstrGraph extends PolyGraph {
  private _byPubkey = new Map<string, Set<string>>()
  private _byKind = new Map<number, Set<string>>()
  private _byKindPubkey = new Map<string, string>()
  private _byReplaceableKey = new Map<string, Set<string>>()

  constructor(adapter?: PersistenceAdapter) {
    super(
      adapter ?? (testPersistenceFactory
        ? testPersistenceFactory(DB_NAME)
        : new BinaryStoreAdapter({ storeDir: DB_NAME })),
      HOT_CACHE_MAX,
      undefined,
      undefined,
      (onChange) => new BoundedVectorIndex(VECTOR_WORKING_SET_MAX, onChange, crossSpaceSimilarity),
    )
    // Nodes are built from unauthenticated relay content — bound payload/vector
    // size so a hostile or misbehaving relay can't inflate memory via one event.
    // Semantic video embeddings are currently 384-dimensional. Keep the
    // limit bounded, but large enough for the browser model and future local
    // providers.
    this.setResourceLimits({ maxNodePayloadBytes: 256 * 1024, maxVectorDimensions: 512 })
  }

  /**
   * Polypack 3.1 validates provenance metadata on every update. Older
   * persisted records may contain a serialized null memoryClass; normalize it
   * away before an incremental update so legacy cache entries remain writable.
   */
  override updateNode(...args: Parameters<PolyGraph['updateNode']>): ReturnType<PolyGraph['updateNode']> {
    const node = this.nodes.get(args[0])
    if (node && (node as PolyNode & { memoryClass?: unknown }).memoryClass === null) {
      delete (node as PolyNode & { memoryClass?: unknown }).memoryClass
      this.markDirty(node.id)
    }
    return super.updateNode(...args)
  }

  protected override onNodeIndex(node: PolyNode): void {
    const data = node.data as Record<string, unknown>
    const kind = data.kind as number | undefined
    const pubkey = data.pubkey as string | undefined
    const id = node.id

    if (pubkey) {
      if (!this._byPubkey.has(pubkey)) this._byPubkey.set(pubkey, new Set())
      this._byPubkey.get(pubkey)!.add(id)
    }

    if (kind !== undefined) {
      if (!this._byKind.has(kind)) this._byKind.set(kind, new Set())
      this._byKind.get(kind)!.add(id)

      if (pubkey) {
        const key = `${kind}:${pubkey}`
        const existingId = this._byKindPubkey.get(key)
        if (!existingId || ((data.created_at as number) ?? 0) > ((this.nodes.get(existingId)?.data.created_at as number) ?? 0)) {
          this._byKindPubkey.set(key, id)
        }
      }
    }

    const replaceableKey = data.replaceableKey as string | undefined
    if (replaceableKey) {
      if (!this._byReplaceableKey.has(replaceableKey)) this._byReplaceableKey.set(replaceableKey, new Set())
      this._byReplaceableKey.get(replaceableKey)!.add(id)
    }
  }

  protected override onNodeUnindex(id: string, node: PolyNode): void {
    const data = node.data as Record<string, unknown>
    const kind = data.kind as number | undefined
    const pubkey = data.pubkey as string | undefined

    if (pubkey) {
      const set = this._byPubkey.get(pubkey)
      set?.delete(id)
      if (set?.size === 0) this._byPubkey.delete(pubkey)

      if (kind !== undefined) {
        const key = `${kind}:${pubkey}`
        if (this._byKindPubkey.get(key) === id) this._byKindPubkey.delete(key)
      }
    }

    if (kind !== undefined) {
      const set = this._byKind.get(kind)
      set?.delete(id)
      if (set?.size === 0) this._byKind.delete(kind)
    }

    const replaceableKey = data.replaceableKey as string | undefined
    if (replaceableKey) {
      const ids = this._byReplaceableKey.get(replaceableKey)
      ids?.delete(id)
      if (ids?.size === 0) this._byReplaceableKey.delete(replaceableKey)
    }
  }

  async putReplaceable(node: PolyNode): Promise<boolean> {
    const replaceableKey = node.data.replaceableKey as string
    if (!replaceableKey) {
      this.addNode(node)
      return true
    }

    const nodeCreatedAt = (node.data.created_at as number) ?? 0

    const existingByKeyIds = this._byReplaceableKey.get(replaceableKey)
    if (existingByKeyIds) {
      for (const existingId of existingByKeyIds) {
        if (existingId === node.id) continue
        const existing = this.nodes.get(existingId)
        if (!existing) continue
        const existingCreatedAt = (existing.data.created_at as number) ?? 0
        if (existingCreatedAt <= nodeCreatedAt) {
          this.removeNode(existing.id)
        } else {
          return false
        }
      }
    }

    const persisted = await this.persistence.queryNodes?.({ attributes: { replaceableKey } })
    if (persisted) {
      for (const old of persisted) {
        if (old.id === node.id) continue
        const oldCreatedAt = (old.data.created_at as number) ?? 0
        if (oldCreatedAt <= nodeCreatedAt) {
          await this.persistence.deleteNode(old.id)
        } else {
          return false
        }
      }
    }

    const existing = this.nodes.get(node.id)
    if (existing) {
      Object.assign(existing.data, node.data)
      existing.updatedAt = node.updatedAt
      existing.vector = node.vector
      if (node.vector) this.markVectorDirty(node.id)
      this.touchHotCache(node.id)
      this.markDirty(node.id)
      this.emitChange({ type: 'node_updated', nodeId: node.id, nodeType: node.type })
    } else {
      this.addNode(node)
    }
    return true
  }

  /** Restore only the newest durable video vectors into the bounded working set. */
  override async warm(): Promise<void> {
    await super.warm()
    const shapes = await this.persistence.queryNodes?.({
      nodeTypes: ['video_shape'],
      orderBy: { field: 'insertOrder', direction: 'desc' },
      limit: VECTOR_WORKING_SET_MAX,
    })
    if (!shapes?.length) return

    const ids = shapes.map((shape) => shape.id.startsWith('shp:') ? shape.id.slice(4) : shape.id)
    const vectors = this.persistence.getVectors
      ? await this.persistence.getVectors(ids)
      : (await this.persistence.getAllVectors()).filter(({ id }) => ids.includes(id))
    for (const { id, vector } of vectors) {
      if (!this.vectors.has(id)) this.vectors.hydrate(id, vector)
    }
  }

  byPubkey(pubkey: string, type?: NodeType): PolyNode[] {
    const ids = this._byPubkey.get(pubkey)
    if (!ids) return []
    const results: PolyNode[] = []
    for (const id of ids) {
      const node = this.nodes.get(id)
      if (node && (!type || node.type === type)) results.push(node as unknown as PolyNode)
    }
    return results
  }

  byKindPubkey(kind: number, pubkey: string): PolyNode | undefined {
    const id = this._byKindPubkey.get(`${kind}:${pubkey}`)
    if (!id) return undefined
    const node = this.nodes.get(id)
    return node as unknown as PolyNode | undefined
  }

  byKind(kind: number, type?: NodeType): PolyNode[] {
    const ids = this._byKind.get(kind)
    if (!ids) return []
    const results: PolyNode[] = []
    for (const id of ids) {
      const node = this.nodes.get(id)
      if (node && (!type || node.type === type)) results.push(node as unknown as PolyNode)
    }
    return results
  }

  /**
   * All loaded nodes of `type`, as live references — unlike
   * `whereType()`, this does not `structuredClone` every node, so it is safe
   * to call from hot render/query paths. Callers must treat the returned
   * nodes (and their `data`) as read-only.
   */
  nodesOfType(type: NodeType): PolyNode[] {
    const ids = this._byType.get(type)
    if (!ids) return []
    const results: PolyNode[] = []
    for (const id of ids) {
      const node = this.nodes.get(id)
      if (node) results.push(node as unknown as PolyNode)
    }
    return results
  }

  /** Number of loaded nodes of `type` — O(1), no cloning. */
  countOfType(type: NodeType): number {
    return this._byType.get(type)?.size ?? 0
  }

  /**
   * Loaded event nodes that reference `rawEventId` via an `e` tag (the
   * `REFERENCES` edge materialized for reply/thread events). Accepts either a
   * raw event id or an already-`evt:`-prefixed node id. Non-cloning.
   */
  byETag(rawEventId: string): PolyNode[] {
    const targetId = rawEventId.startsWith('evt:') ? rawEventId : `evt:${rawEventId}`
    const sources = this.nodeToEdgeMap.get(targetId)
    if (!sources) return []
    const results: PolyNode[] = []
    for (const src of sources) {
      const srcEdges = this.edges.get(src)
      if (srcEdges && [...srcEdges.values()].some(e => e.type === 'REFERENCES' && e.target === targetId)) {
        const node = this.nodes.get(src)
        if (node) results.push(node as unknown as PolyNode)
      }
    }
    return results
  }

  /**
   * Loaded event nodes that mention `pubkey` via a `p` tag (the `MENTIONS`
   * edge materialized for contact-list events). Non-cloning.
   */
  byMention(pubkey: string, type?: NodeType): PolyNode[] {
    const results: PolyNode[] = []
    for (const src of this.getEdgeSources(pubkey, 'MENTIONS')) {
      const node = this.nodes.get(src)
      if (node && (!type || node.type === type)) results.push(node as unknown as PolyNode)
    }
    return results
  }

  whereFieldRange(field: string, range: { above?: number; below?: number }, type?: NodeType): PolyNode[] {
    const results: PolyNode[] = []
    const candidates = type ? this._byType.get(type) : null
    const source = candidates
      ? [...candidates].map(id => this.nodes.get(id)).filter(Boolean) as PolyNode[]
      : [...this.nodes.values()]
    for (const node of source) {
      if (type && node.type !== type) continue
      const val = (node.data as Record<string, unknown>)[field] as number | undefined
      if (val === undefined) continue
      if (range.above !== undefined && val <= range.above) continue
      if (range.below !== undefined && val >= range.below) continue
      results.push(node as unknown as PolyNode)
    }
    return results
  }

  countByFieldRange(field: string, range: { above?: number; below?: number }, type?: NodeType): number {
    let count = 0
    const candidates = type ? this._byType.get(type) : null
    const source = candidates
      ? [...candidates].map(id => this.nodes.get(id)).filter(Boolean) as PolyNode[]
      : [...this.nodes.values()]
    for (const node of source) {
      if (type && node.type !== type) continue
      const val = (node.data as Record<string, unknown>)[field] as number | undefined
      if (val === undefined) continue
      if (range.above !== undefined && val <= range.above) continue
      if (range.below !== undefined && val >= range.below) continue
      count++
    }
    return count
  }

  recentBy(field: 'insertOrder' | 'created_at', limit: number, type?: NodeType): PolyNode[] {
    const candidates: PolyNode[] = []
    const source = type ? this._byType.get(type) : null
    const nodes = source
      ? [...source].map(id => this.nodes.get(id)).filter(Boolean) as PolyNode[]
      : [...this.nodes.values()]
    for (const node of nodes) {
      if (type && node.type !== type) continue
      if ((node.data[field] as number | undefined) !== undefined) {
        candidates.push(node as unknown as PolyNode)
      }
    }
    return candidates
      .sort((a, b) => ((b.data[field] as number) ?? 0) - ((a.data[field] as number) ?? 0))
      .slice(0, limit)
  }
}
