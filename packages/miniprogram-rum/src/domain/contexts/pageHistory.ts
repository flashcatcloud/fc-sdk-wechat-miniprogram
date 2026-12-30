import type { PageStateServerEntry, RawRumViewEvent } from '../../rawRumEvent.types'

export interface PageHistoryEntry {
  id: string
  name: string
  /** Underlying miniprogram route for auto-tracked pages; omitted for manual pages. */
  route?: string
  startTime: number
  /** Whether the session owning this page was selected for collection. */
  isTracked?: boolean
  loadTime?: number
  showTime?: number
  referrer?: string
  loadingType?: 'initial_load' | 'route_change'
  documentVersion: number
  updateIntervalId?: ReturnType<typeof setInterval>
  pageStates?: PageStateServerEntry[]
  metrics?: Partial<RawRumViewEvent['view']>
  foregroundStartTime?: number
  foregroundDuration?: number
}
