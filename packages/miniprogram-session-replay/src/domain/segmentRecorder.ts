import type { Screen, WireframeMutations } from './wireframes'
import { diffWireframes } from './wireframes'

/** The RUM view the recording belongs to. */
export interface RumView {
  applicationId: string
  sessionId: string
  viewId: string
  /** When true, finalized segments stay in a 60s rolling buffer until released on error. */
  withheld?: boolean
}

export type ReplayRecord = { type: number; timestamp: number; data: Record<string, unknown> }

/** One uploadable segment: its records and what they belong to. */
export interface Segment {
  application: { id: string }
  session: { id: string }
  view: { id: string }
  start: number
  end: number
  records_count: number
  index_in_view: number
  has_full_snapshot: boolean
  source: 'miniprogram'
  records: ReplayRecord[]
}

const RECORD_META = 4
const RECORD_FOCUS = 6
const RECORD_FULL_SNAPSHOT = 10
const RECORD_INCREMENTAL = 11
const SOURCE_MUTATION = 0
const SOURCE_POINTER = 9
export const WITHHELD_BUFFER_DURATION_MS = 60_000
const MAX_WITHHELD_SEGMENTS = 15

/**
 * Builds segments from screens and taps. Every segment starts with a full snapshot,
 * so each one plays on its own; a view change closes the segment of the old view.
 *
 * When a view is marked `withheld`, finalized segments are kept in a bounded 60-second
 * in-memory ring buffer instead of being uploaded, and are only emitted if `release()`
 * is called for that same session (for example when an error occurs).
 */
export class SegmentRecorder {
  private view: RumView | undefined
  private screen: Screen | undefined
  private records: ReplayRecord[] = []
  private indexInView = 0
  // Whether the segment holds anything beyond the snapshot it starts with.
  private pending = false
  private withheldSegments: Segment[] = []

  constructor(
    private readonly currentView: () => RumView | undefined,
    private readonly upload: (segment: Segment) => void,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records a screen capture. Returns true when a snapshot or diff was appended. */
  onScreen(screen: Screen): boolean {
    if (!this.followView()) {
      return false
    }
    const now = this.now()
    if (this.screen === undefined) {
      this.startSegment(screen, now)
      this.pending = true
      return true
    }
    this.refreshExpiredWithheldBase(now)
    const mutations: WireframeMutations | undefined = diffWireframes(this.screen.wireframes, screen.wireframes)
    this.screen = screen
    if (mutations !== undefined) {
      this.records.push({
        type: RECORD_INCREMENTAL,
        timestamp: now,
        data: { source: SOURCE_MUTATION, adds: mutations.adds, removes: mutations.removes, updates: mutations.updates },
      })
      this.pending = true
      return true
    }
    return false
  }

  onTap(x: number, y: number): void {
    if (!this.followView() || this.screen === undefined) {
      return
    }
    const timestamp = this.now()
    this.refreshExpiredWithheldBase(timestamp)
    for (const pointerEventType of ['down', 'up']) {
      this.records.push({
        type: RECORD_INCREMENTAL,
        timestamp,
        data: { source: SOURCE_POINTER, pointerEventType, pointerType: 'touch', pointerId: 0, x: Math.round(x), y: Math.round(y) },
      })
    }
    this.pending = true
  }

  /** Hands over the segment if it holds anything new. */
  flush(): void {
    this.followView()
    this.ship()
  }

  /** Releases withheld segments for `sessionId` and ships the current pending segment. */
  release(sessionId: string): boolean {
    let emitted = 0
    const view = this.currentView()
    if (this.view !== undefined) {
      const sessionChanged = view === undefined || view.sessionId !== this.view.sessionId
      const viewChanged = view === undefined || view.viewId !== this.view.viewId || sessionChanged
      if (viewChanged) {
        this.ship()
        if (sessionChanged && this.view.sessionId === sessionId) {
          emitted += this.emitWithheld(sessionId)
        }
        this.reset()
        if (sessionChanged) {
          if (this.withheldSegments.some((s) => s.session.id === sessionId)) {
            emitted += this.emitWithheld(sessionId)
          }
          this.withheldSegments = []
        }
      }
    }
    const hasBuffered = this.withheldSegments.some((s) => s.session.id === sessionId)
    const activeSameSession = (this.view?.sessionId ?? view?.sessionId) === sessionId
    if (!hasBuffered && !activeSameSession) {
      return emitted > 0
    }
    if (this.view === undefined && view !== undefined && view.sessionId === sessionId) {
      this.view = { ...view, withheld: false }
    }
    const wasWithheld = this.view?.withheld === true || hasBuffered
    if (wasWithheld) {
      emitted += this.emitWithheld(sessionId)
    }
    if (this.view?.sessionId === sessionId) {
      this.view = { ...this.view, withheld: false }
      const now = this.now()
      this.refreshExpiredWithheldBase(now)
      if (!this.pending && emitted === 0 && this.screen !== undefined) {
        // Every prior buffered segment aged out past 60s and the page stayed idle;
        // emit a fresh snapshot of the current screen so the error links to a playable replay.
        this.startSegment(this.screen, now)
        this.pending = true
      }
      if (this.ship()) {
        emitted++
      }
    }
    return emitted > 0
  }

  /**
   * Follows RUM to its current view: closes the segment of a view that ended. The new view's
   * first segment starts with its own first capture, not with what the old page showed.
   * False when RUM records nothing now.
   */
  private followView(): boolean {
    const view = this.currentView()
    if (this.view !== undefined) {
      const sessionChanged = view === undefined || view.sessionId !== this.view.sessionId
      const viewChanged = view === undefined || view.viewId !== this.view.viewId || sessionChanged
      if (viewChanged) {
        this.ship()
        this.reset()
        if (sessionChanged) {
          this.withheldSegments = []
        }
      } else if (this.view.withheld && !view.withheld) {
        this.emitWithheld(view.sessionId)
      }
    }
    if (view === undefined) {
      this.withheldSegments = []
      return false
    }
    this.view = view
    return true
  }

  private refreshExpiredWithheldBase(nowMs: number): void {
    if (
      this.view?.withheld &&
      !this.pending &&
      this.screen !== undefined &&
      this.records.length > 0 &&
      nowMs - this.records[0].timestamp > WITHHELD_BUFFER_DURATION_MS
    ) {
      this.startSegment(this.screen, nowMs)
    }
  }

  private emitWithheld(sessionId: string): number {
    const cutoff = this.now() - WITHHELD_BUFFER_DURATION_MS
    const toEmit = this.withheldSegments.filter((s) => s.session.id === sessionId && s.end >= cutoff)
    this.withheldSegments = []
    // Re-index contiguously per view starting from 0 after dropping expired segments,
    // including resetting to 0 when all prior buffered segments aged out past 60s.
    const countsByView = new Map<string, number>()
    for (const seg of toEmit) {
      const idx = countsByView.get(seg.view.id) ?? 0
      countsByView.set(seg.view.id, idx + 1)
      this.upload({ ...seg, index_in_view: idx })
    }
    if (this.view?.sessionId === sessionId) {
      this.indexInView = countsByView.get(this.view.viewId) ?? 0
    }
    return toEmit.length
  }

  private pruneWithheld(nowMs: number, sessionId: string): void {
    const cutoff = nowMs - WITHHELD_BUFFER_DURATION_MS
    this.withheldSegments = this.withheldSegments.filter(
      (s) => s.session.id === sessionId && s.end >= cutoff,
    )
    if (this.withheldSegments.length > MAX_WITHHELD_SEGMENTS) {
      this.withheldSegments = this.withheldSegments.slice(this.withheldSegments.length - MAX_WITHHELD_SEGMENTS)
    }
  }

  private ship(): boolean {
    if (!this.pending || this.view === undefined || this.screen === undefined) {
      return false
    }
    const records = this.records
    const segment: Segment = {
      application: { id: this.view.applicationId },
      session: { id: this.view.sessionId },
      view: { id: this.view.viewId },
      start: records[0].timestamp,
      end: records[records.length - 1].timestamp,
      records_count: records.length,
      index_in_view: this.indexInView,
      has_full_snapshot: true,
      source: 'miniprogram',
      records,
    }
    let uploaded = false
    if (this.view.withheld) {
      this.withheldSegments.push(segment)
      this.pruneWithheld(segment.end, this.view.sessionId)
    } else {
      this.upload(segment)
      uploaded = true
    }
    this.indexInView++
    this.startSegment(this.screen, this.now())
    return uploaded
  }

  private reset(): void {
    this.view = undefined
    this.screen = undefined
    this.records = []
    this.indexInView = 0
    this.pending = false
  }

  private startSegment(screen: Screen, timestamp: number): void {
    this.screen = screen
    this.pending = false
    this.records = [
      { type: RECORD_META, timestamp, data: { width: screen.width, height: screen.height, href: '' } },
      { type: RECORD_FOCUS, timestamp, data: { has_focus: true } },
      { type: RECORD_FULL_SNAPSHOT, timestamp, data: { wireframes: screen.wireframes } },
    ]
  }
}
