import type { QueriedNode } from './wireframes'
import { MARK_CLASS, QUERY_PROPERTIES, QUERY_STYLES } from './wireframes'

declare const wx: {
  createSelectorQuery: () => SelectorQuery
  getWindowInfo?: () => { windowWidth: number; windowHeight: number }
  getSystemInfoSync: () => { windowWidth: number; windowHeight: number }
}

interface SelectorQuery {
  in: (scope: unknown) => SelectorQuery
  selectAll: (selector: string) => {
    fields: (fields: Record<string, unknown>, callback?: (result: unknown) => void) => SelectorQuery
  }
  exec: (callback: (results: unknown[]) => void) => void
}

const FIELDS = { dataset: true, rect: true, size: true, computedStyle: QUERY_STYLES, properties: QUERY_PROPERTIES }

export function viewportSize(): { width: number; height: number } {
  const info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync()
  return { width: info.windowWidth, height: info.windowHeight }
}

function key(node: QueriedNode): string {
  return `${String(node.dataset?.fci)}|${node.left}|${node.top}|${node.width}|${node.height}`
}

/**
 * Every marked node of the page, in document order: the page's own nodes, and through
 * `>>>` those inside its components. The second selector misses only the outermost marked
 * nodes, which the first one finds.
 */
export function queryMarkedNodes(page: unknown, callback: (nodes: QueriedNode[]) => void): void {
  wx.createSelectorQuery().in(page)
    .selectAll(`.${MARK_CLASS}`).fields(FIELDS)
    .selectAll(`.${MARK_CLASS} >>> .${MARK_CLASS}`).fields(FIELDS)
    .exec((results) => {
      const own = (results[0] as QueriedNode[] | null) ?? []
      const nested = (results[1] as QueriedNode[] | null) ?? []
      const nestedKeys = new Set(nested.map(key))
      callback(own.filter((node) => !nestedKeys.has(key(node))).concat(nested))
    })
}
