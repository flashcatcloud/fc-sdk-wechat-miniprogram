/**
 * Turns the nodes a selector query returns into mobile Session Replay wireframes
 * (the format the Android, iOS and HarmonyOS SDKs record), and diffs two screens.
 *
 * The query sees only nodes marked by `flashcat-replay-mark`: every element carries
 * the class `fc-r` and a template id in `data-fci`; text-only elements copy their text
 * into `data-fct`; media and input elements name their tag in `data-fcn`.
 */

export type TextAndInputPrivacy = 'mask-all' | 'mask-all-inputs' | 'mask-sensitive-inputs'

export interface Wireframe {
  id: number
  type: 'shape' | 'text' | 'placeholder'
  x: number
  y: number
  width: number
  height: number
  clip?: { top: number; bottom: number; left: number; right: number }
  shapeStyle?: { backgroundColor?: string; cornerRadius?: number; opacity?: number }
  border?: { color: string; width: number }
  text?: string
  textStyle?: { family: string; size: number; color: string }
  textPosition?: {
    padding?: { top: number; bottom: number; left: number; right: number }
    alignment: { horizontal: 'left' | 'center' | 'right'; vertical: 'top' | 'center' | 'bottom' }
  }
  label?: string
}

export interface Screen {
  width: number
  height: number
  wireframes: Wireframe[]
}

/** What `fields()` returns for one node. */
export interface QueriedNode {
  dataset?: Record<string, unknown>
  left: number
  top: number
  width: number
  height: number
  value?: unknown
  placeholder?: unknown
  password?: unknown
  type?: unknown
  [style: string]: unknown
}

export const MARK_CLASS = 'fc-r'

export const QUERY_STYLES = [
  'background-color', 'color', 'font-size', 'font-family', 'border-radius', 'border-top-width',
  'border-top-color', 'border-top-style', 'opacity', 'visibility', 'text-align',
  'padding-top', 'padding-bottom', 'padding-left', 'padding-right',
]

export const QUERY_PROPERTIES = ['value', 'placeholder', 'password', 'type']

const PLACEHOLDER_LABELS: Record<string, string> = {
  image: 'Image', video: 'Video', canvas: 'Canvas', map: 'Map', camera: 'Camera',
  'live-player': 'Video', 'live-pusher': 'Video', 'web-view': 'Web View',
}

const INPUT_TAGS = new Set(['input', 'textarea'])

/** Gives each node a stable number: the same template node, at the same position among its copies, keeps its id. */
export class WireframeIds {
  private readonly ids = new Map<string, number>()
  private next = 1

  idOf(templateId: string, occurrence: number): number {
    const key = `${templateId}#${occurrence}`
    let id = this.ids.get(key)
    if (id === undefined) {
      id = this.next++
      this.ids.set(key, id)
    }
    return id
  }
}

/** `rgb(1, 2, 3)` / `rgba(1, 2, 3, 0.5)` → `#010203ff` / `#01020380`; undefined when fully transparent. */
export function toHexColor(css: unknown): string | undefined {
  const m = /^rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\s*\)$/.exec(String(css ?? '').trim())
  if (!m) {
    return undefined
  }
  const alpha = m[4] === undefined ? 1 : Number(m[4])
  if (alpha <= 0) {
    return undefined
  }
  const hex = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')
  return `#${hex(Number(m[1]))}${hex(Number(m[2]))}${hex(Number(m[3]))}${hex(alpha * 255)}`
}

function px(value: unknown): number {
  const n = parseFloat(String(value ?? ''))
  return Number.isFinite(n) ? n : 0
}

function mask(text: string): string {
  return text.replace(/\S/g, 'x')
}

function textOf(node: QueriedNode, tag: string | undefined, privacy: TextAndInputPrivacy): string | undefined {
  if (tag !== undefined && INPUT_TAGS.has(tag)) {
    const value = node.value === undefined || node.value === null ? '' : String(node.value)
    if (value === '') {
      const placeholder = node.placeholder ? String(node.placeholder) : ''
      return privacy === 'mask-all' ? mask(placeholder) : placeholder
    }
    const sensitive = node.password === true || ['idcard', 'number', 'digit', 'safe-password', 'nickname'].includes(String(node.type))
    return privacy === 'mask-sensitive-inputs' && !sensitive ? value : '***'
  }
  const text = node.dataset?.fct
  if (text === undefined || text === null || String(text).trim() === '') {
    return undefined
  }
  return privacy === 'mask-all' ? mask(String(text)) : String(text)
}

function horizontal(align: unknown): 'left' | 'center' | 'right' {
  const a = String(align ?? '')
  return a === 'center' ? 'center' : a === 'right' || a === 'end' ? 'right' : 'left'
}

/**
 * Builds the wireframes of one capture. `nodes` come in document order; nodes outside
 * the viewport are dropped and nodes cut by its edge carry a clip.
 */
export function buildScreen(
  nodes: QueriedNode[],
  viewport: { width: number; height: number },
  privacy: TextAndInputPrivacy,
  ids: WireframeIds,
): Screen {
  const wireframes: Wireframe[] = []
  const occurrences = new Map<string, number>()
  for (const node of nodes) {
    const templateId = node.dataset?.fci === undefined ? undefined : String(node.dataset.fci)
    if (templateId === undefined) {
      continue
    }
    const occurrence = occurrences.get(templateId) ?? 0
    occurrences.set(templateId, occurrence + 1)
    if (node.visibility === 'hidden' || px(node.opacity === undefined ? 1 : node.opacity) === 0 ||
      node.width <= 0 || node.height <= 0) {
      continue
    }
    const x = node.left
    const y = node.top
    const clip = {
      top: Math.max(0, -y),
      bottom: Math.max(0, y + node.height - viewport.height),
      left: Math.max(0, -x),
      right: Math.max(0, x + node.width - viewport.width),
    }
    if (clip.top + clip.bottom >= node.height || clip.left + clip.right >= node.width) {
      continue
    }
    const clipped = clip.top + clip.bottom + clip.left + clip.right > 0 ? clip : undefined
    const base = ids.idOf(templateId, occurrence) * 2
    const frame = { x, y, width: node.width, height: node.height, ...(clipped ? { clip: clipped } : {}) }
    const tag = node.dataset?.fcn === undefined ? undefined : String(node.dataset.fcn)

    if (tag !== undefined && PLACEHOLDER_LABELS[tag] !== undefined) {
      wireframes.push({ id: base, type: 'placeholder', ...frame, label: PLACEHOLDER_LABELS[tag] })
      continue
    }

    const background = toHexColor(node['background-color'])
    const borderWidth = node['border-top-style'] === 'none' ? 0 : px(node['border-top-width'])
    const borderColor = borderWidth > 0 ? toHexColor(node['border-top-color']) : undefined
    if (background !== undefined || borderColor !== undefined) {
      const radius = px(node['border-radius'])
      wireframes.push({
        id: base,
        type: 'shape',
        ...frame,
        shapeStyle: {
          ...(background ? { backgroundColor: background } : {}),
          ...(radius > 0 ? { cornerRadius: radius } : {}),
        },
        ...(borderColor ? { border: { color: borderColor, width: borderWidth } } : {}),
      })
    }

    const text = textOf(node, tag, privacy)
    if (text !== undefined && text !== '') {
      wireframes.push({
        id: base + 1,
        type: 'text',
        ...frame,
        text,
        textStyle: {
          family: node['font-family'] ? `${String(node['font-family'])}, sans-serif` : 'sans-serif',
          size: px(node['font-size']) || 14,
          color: toHexColor(node.color) ?? '#000000ff',
        },
        textPosition: {
          padding: {
            top: px(node['padding-top']), bottom: px(node['padding-bottom']),
            left: px(node['padding-left']), right: px(node['padding-right']),
          },
          alignment: { horizontal: horizontal(node['text-align']), vertical: 'center' },
        },
      })
    }
  }
  return { width: viewport.width, height: viewport.height, wireframes }
}

export interface WireframeMutations {
  adds: Array<{ previousId?: number; wireframe: Wireframe }>
  removes: Array<{ id: number }>
  updates: Wireframe[]
}

/** The fields a wireframe sets, nested ones included. */
function fieldsOf(w: Wireframe): string {
  return Object.keys(w).sort().map((k) => {
    const v = (w as unknown as Record<string, unknown>)[k]
    return v !== null && typeof v === 'object' ? `${k}(${Object.keys(v).sort().join(',')})` : k
  }).join(',')
}

/**
 * What changed from `before` to `after`. An update only carries the fields it sets, so a
 * wireframe that lost a field (a border, a clip, a background) is removed and added again,
 * as is one that moved in the stacking order; one that only changed values is sent whole.
 */
export function diffWireframes(before: Wireframe[], after: Wireframe[]): WireframeMutations | undefined {
  const previous = new Map(before.map((w) => [w.id, w]))
  const kept = new Set(after.map((w) => w.id))
  // The order of the wireframes both screens share, as it was before.
  const sharedBefore = before.filter((w) => kept.has(w.id)).map((w) => w.id)
  const sharedAfter = after.filter((w) => previous.has(w.id)).map((w) => w.id)
  const moved = new Set<number>(after.filter((w) => {
    const old = previous.get(w.id)
    return old !== undefined && fieldsOf(old) !== fieldsOf(w)
  }).map((w) => w.id))
  // Longest stretch kept in place is approximated by walking both orders together.
  let i = 0
  for (const id of sharedAfter) {
    while (i < sharedBefore.length && sharedBefore[i] !== id && moved.has(sharedBefore[i])) {
      i++
    }
    if (sharedBefore[i] === id) {
      i++
    } else if (!moved.has(id)) {
      moved.add(id)
    }
  }

  const removes = before.filter((w) => !kept.has(w.id) || moved.has(w.id)).map((w) => ({ id: w.id }))
  const adds: WireframeMutations['adds'] = []
  const updates: Wireframe[] = []
  let previousId: number | undefined
  for (const w of after) {
    const old = previous.get(w.id)
    if (old === undefined || moved.has(w.id)) {
      adds.push(previousId === undefined ? { wireframe: w } : { previousId, wireframe: w })
    } else if (JSON.stringify(old) !== JSON.stringify(w)) {
      updates.push(w)
    }
    previousId = w.id
  }
  if (adds.length === 0 && removes.length === 0 && updates.length === 0) {
    return undefined
  }
  return { adds, removes, updates }
}
