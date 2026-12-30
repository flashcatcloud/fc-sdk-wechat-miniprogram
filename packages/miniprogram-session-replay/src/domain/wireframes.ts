/**
 * Turns the nodes a selector query returns into mobile Session Replay wireframes
 * (the format the Android, iOS and HarmonyOS SDKs record), and diffs two screens.
 *
 * The query sees only nodes marked by `flashcat-replay-mark`: every element carries
 * the class `fc-r` and a template id in `data-fci`; text-only elements copy their text
 * into `data-fct`; media and input elements name their tag in `data-fcn`.
 */

export type TextAndInputPrivacy = 'mask-all' | 'mask-all-inputs' | 'mask-sensitive-inputs'

export interface WireframeClip {
  top: number
  bottom: number
  left: number
  right: number
}

export interface Wireframe {
  id: number
  type: 'shape' | 'text' | 'image' | 'placeholder'
  x: number
  y: number
  width: number
  height: number
  clip?: WireframeClip
  shapeStyle?: { backgroundColor?: string; cornerRadius?: number; opacity?: number }
  border?: { color: string; width: number }
  text?: string
  textStyle?: { family: string; size: number; color: string }
  textPosition?: {
    padding?: { top: number; bottom: number; left: number; right: number }
    alignment: { horizontal: 'left' | 'center' | 'right'; vertical: 'top' | 'center' | 'bottom' }
  }
  url?: string
  imageMode?: string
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
  mark?: Record<string, unknown>
  left: number
  top: number
  width: number
  height: number
  value?: unknown
  placeholder?: unknown
  password?: unknown
  type?: unknown
  src?: unknown
  mode?: unknown
  [style: string]: unknown
}

export interface BuildScreenOptions {
  /** Replace all images with placeholders even when text is unmasked. Defaults to `privacy === 'mask-all'`. */
  maskImages?: boolean
  /** Maximum number of wireframes emitted per screen. Defaults to 250. */
  maxWireframes?: number
}

export const MARK_CLASS = 'fc-r'
export const DEFAULT_MAX_WIREFRAMES = 250
const MAX_IMAGE_URL_LENGTH = 2048

export const QUERY_STYLES = [
  'background-color', 'background-image', 'color', 'font-size', 'font-family',
  'border-radius', 'border-top-width', 'border-top-color', 'border-top-style',
  'opacity', 'visibility', 'text-align', 'position', 'z-index',
  'padding-top', 'padding-bottom', 'padding-left', 'padding-right',
]

export const QUERY_PROPERTIES = ['value', 'placeholder', 'password', 'type', 'src', 'mode']

const PLACEHOLDER_LABELS: Record<string, string> = {
  image: 'Image', video: 'Video', canvas: 'Canvas', map: 'Map', camera: 'Camera',
  'live-player': 'Video', 'live-pusher': 'Video', 'web-view': 'Web View',
}

const INPUT_TAGS = new Set(['input', 'textarea'])

// Omit stretch modes (`scaleToFill`, `widthFix`, `heightFix`) since the player defaults
// to 100% 100% fill; omitting them avoids redundant payload fields and lets fieldMask
// cleanly reset sizing when an image switches back to stretch mode.
const NON_DEFAULT_IMAGE_MODES = new Set([
  'aspectFit', 'aspectFill',
  'top', 'bottom', 'center', 'left', 'right',
  'top left', 'top right', 'bottom left', 'bottom right',
])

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
  if (!Number.isFinite(alpha) || alpha <= 0) {
    return undefined
  }
  const hex = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')
  return `#${hex(Number(m[1]))}${hex(Number(m[2]))}${hex(Number(m[3]))}${hex(alpha * 255)}`
}

const GRADIENT_START_RE = /^(?:repeating-)?(?:linear|radial|conic)-gradient\(/i
const COLOR_STOP_RE = /rgba?\(\s*\d+,\s*\d+,\s*\d+(?:,\s*[\d.]+)?\s*\)|#([0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3})\b/gi

/** Returns the argument slice inside the first balanced `(...)` starting at `openParen`. */
function firstParenSlice(value: string, openParen: number): string {
  let depth = 0
  for (let i = openParen; i < value.length; i++) {
    if (value[i] === '(') depth++
    else if (value[i] === ')') {
      depth--
      if (depth === 0) return value.slice(openParen + 1, i)
    }
  }
  return value.slice(openParen + 1)
}

/**
 * Extracts the first visible color stop from a CSS gradient `background-image` so buttons
 * and badges styled with `linear-gradient(...)` remain visible in wireframes.
 */
export function toGradientFallbackColor(css: unknown): string | undefined {
  const value = String(css ?? '').trim()
  const startMatch = GRADIENT_START_RE.exec(value)
  if (!startMatch) {
    return undefined
  }
  // Scope scanning to the first gradient call so trailing `url(...#hash)` layers are ignored.
  const args = firstParenSlice(value, startMatch[0].length - 1)
  COLOR_STOP_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = COLOR_STOP_RE.exec(args)) !== null) {
    if (match[1] === undefined) {
      const hex = toHexColor(match[0])
      if (hex !== undefined) {
        return hex
      }
      continue
    }
    const raw = match[1].toLowerCase()
    if (raw.length === 3) {
      return `#${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}ff`
    }
    if (raw.length === 6) {
      return `#${raw}ff`
    }
    if (raw.length === 8 && parseInt(raw.slice(6), 16) > 0) {
      return `#${raw}`
    }
  }
  return undefined
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (ipv4) {
    const a = Number(ipv4[1])
    const b = Number(ipv4[2])
    const c = Number(ipv4[3])
    const d = Number(ipv4[4])
    if (a > 255 || b > 255 || c > 255 || d > 255) {
      return true
    }
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    return false
  }
  if (host.includes(':')) {
    // Reject loopback, unspecified, ULA, link-local, and IPv4-mapped IPv6 literals.
    return host === '::1' || host === '::' || /^f[cd]/i.test(host) || /^fe[89ab]/i.test(host) || host.startsWith('::ffff:')
  }
  return false
}

/** Accepts only safe public HTTPS URLs so local package paths, private hosts, credentials, and unsafe schemes never reach the player. */
export function toSafeImageUrl(src: unknown): string | undefined {
  if (typeof src !== 'string') {
    return undefined
  }
  const url = src.trim()
  if (url.length === 0 || url.length > MAX_IMAGE_URL_LENGTH || !url.startsWith('https://')) {
    return undefined
  }
  // Reject quotes, parentheses, backslashes, whitespace and control chars that could break CSS url().
  if (/[\s"'()\\\u0000-\u001f\u007f]/.test(url)) {
    return undefined
  }
  // Parse authority without relying on global URL (missing on older miniprogram runtimes).
  const rest = url.slice('https://'.length)
  const sep = rest.search(/[/?#]/)
  const authority = sep === -1 ? rest : rest.slice(0, sep)
  if (!authority || authority.includes('@')) {
    return undefined
  }
  let hostname: string
  if (authority.startsWith('[')) {
    const closeBracket = authority.indexOf(']')
    if (closeBracket === -1) {
      return undefined
    }
    hostname = authority.slice(0, closeBracket + 1)
    const after = authority.slice(closeBracket + 1)
    if (after && !/^:\d{1,5}$/.test(after)) {
      return undefined
    }
  } else {
    const colon = authority.indexOf(':')
    if (colon !== -1) {
      if (!/^\d{1,5}$/.test(authority.slice(colon + 1))) {
        return undefined
      }
      hostname = authority.slice(0, colon)
    } else {
      hostname = authority
    }
  }
  if (!hostname || !/^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)$/.test(hostname) || isPrivateOrLocalHost(hostname)) {
    return undefined
  }
  return url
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

function imageModeOf(mode: unknown): string | undefined {
  if (typeof mode !== 'string') {
    return undefined
  }
  return NON_DEFAULT_IMAGE_MODES.has(mode) ? mode : undefined
}

type Bounds = { left: number; top: number; right: number; bottom: number }
const EMPTY_BOUNDS: Bounds = { left: 0, top: 0, right: 0, bottom: 0 }

function fciPrefix(templateId: string): string {
  const dash = templateId.lastIndexOf('-')
  return dash === -1 ? templateId : templateId.slice(0, dash)
}

function parseZIndex(value: unknown): number {
  const n = parseInt(String(value ?? ''), 10)
  return Number.isFinite(n) ? n : 0
}

function rectInside(bounds: Bounds, node: QueriedNode, tolerance = 2): boolean {
  return (
    node.left >= bounds.left - tolerance &&
    node.top >= bounds.top - tolerance &&
    node.left + node.width <= bounds.right + tolerance &&
    node.top + node.height <= bounds.bottom + tolerance
  )
}

/** Picks the enclosing scroll-view bounds when a wx:for template renders multiple scroll-view instances. */
function pickScrollBounds(candidates: Bounds[] | undefined, node: QueriedNode): Bounds | undefined {
  if (!candidates || candidates.length === 0) {
    return undefined
  }
  if (candidates.length === 1) {
    return candidates[0]
  }
  const cx = node.left + node.width / 2
  const cy = node.top + node.height / 2
  let best = candidates[candidates.length - 1]
  let bestDist = Infinity
  for (const b of candidates) {
    const dx = cx < b.left ? b.left - cx : cx > b.right ? cx - b.right : 0
    const dy = cy < b.top ? b.top - cy : cy > b.bottom ? cy - b.bottom : 0
    const dist = dx + dy
    if (dist === 0) {
      return b
    }
    if (dist < bestDist) {
      bestDist = dist
      best = b
    }
  }
  return best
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
  options: BuildScreenOptions = {},
): Screen {
  const maskImages = options.maskImages ?? privacy === 'mask-all'
  const maxWireframes = options.maxWireframes ?? DEFAULT_MAX_WIREFRAMES
  const entries: Array<{ wireframe: Wireframe; layer: number; zIndex: number }> = []
  let hasNonZeroLayer = false
  const fixedRegions: Array<{ prefix: string; bounds: Bounds; layer: number; zIndex: number; scrollId?: string }> = []
  const occurrences = new Map<string, number>()
  const scrollBounds = new Map<string, Bounds[]>()

  const pushWireframe = (wireframe: Wireframe, layer: number, zIndex: number) => {
    if (layer !== 0) {
      hasNonZeroLayer = true
    }
    entries.push({ wireframe, layer, zIndex })
  }

  const findFixedRegion = (prefix: string, node: QueriedNode, scrollId: string | undefined) => {
    for (let i = fixedRegions.length - 1; i >= 0; i--) {
      const region = fixedRegions[i]
      if (region.prefix === prefix && region.scrollId === scrollId && rectInside(region.bounds, node)) {
        return region
      }
    }
    return undefined
  }

  const recordScroll = (id: string, bounds: Bounds) => {
    let list = scrollBounds.get(id)
    if (!list) {
      list = []
      scrollBounds.set(id, list)
    }
    list.push(bounds)
  }

  for (const node of nodes) {
    if (entries.length >= maxWireframes) {
      break
    }
    const templateId = node.dataset?.fci === undefined ? undefined : String(node.dataset.fci)
    if (templateId === undefined) {
      continue
    }
    const tag = node.dataset?.fcn === undefined ? undefined : String(node.dataset.fcn)
    const occurrence = occurrences.get(templateId) ?? 0
    occurrences.set(templateId, occurrence + 1)

    // Nested scroll-views receive their parent scroll-view id via `data-fcp` because WeChat's
    // `mark:fcsv` overrides the outer scroll-view's mark with the inner one's own id.
    const rawParentScroll = tag === 'scroll-view'
      ? node.dataset?.fcp
      : (node.mark?.fcsv !== templateId ? node.mark?.fcsv : undefined)
    const parentScrollId = typeof rawParentScroll === 'string' && rawParentScroll !== templateId
      ? rawParentScroll
      : undefined
    const parentScroll = pickScrollBounds(parentScrollId ? scrollBounds.get(parentScrollId) : undefined, node)
    const minLeft = parentScroll ? Math.max(0, parentScroll.left) : 0
    const minTop = parentScroll ? Math.max(0, parentScroll.top) : 0
    const maxRight = parentScroll ? Math.min(viewport.width, parentScroll.right) : viewport.width
    const maxBottom = parentScroll ? Math.min(viewport.height, parentScroll.bottom) : viewport.height

    const opacity = px(node.opacity === undefined ? 1 : node.opacity)
    const x = node.left
    const y = node.top
    const clip = {
      top: Math.max(0, minTop - y),
      bottom: Math.max(0, y + node.height - maxBottom),
      left: Math.max(0, minLeft - x),
      right: Math.max(0, x + node.width - maxRight),
    }
    const hidden = node.visibility === 'hidden' || opacity <= 0 || node.width <= 0 || node.height <= 0 ||
      clip.top + clip.bottom >= node.height || clip.left + clip.right >= node.width
    if (hidden) {
      if (tag === 'scroll-view') {
        recordScroll(templateId, EMPTY_BOUNDS)
      }
      continue
    }

    // Track `position: fixed` regions (e.g. fixed navbars / bottom bars / modals) so their
    // descendants render at the same stacking layer even when `queryMarkedNodes` splits top-level
    // nodes from nested descendants or when intervening child components carry another fci prefix.
    const prefix = fciPrefix(templateId)
    let layer = 0
    let zIndex = 0
    if (node.position === 'fixed') {
      zIndex = parseZIndex(node['z-index'])
      layer = zIndex < 0 ? -1 : 1
      fixedRegions.push({
        prefix,
        bounds: { left: x, top: y, right: x + node.width, bottom: y + node.height },
        layer,
        zIndex,
        scrollId: parentScrollId,
      })
    } else {
      const enclosing = findFixedRegion(prefix, node, parentScrollId)
      if (enclosing) {
        layer = enclosing.layer
        zIndex = enclosing.zIndex
      }
    }

    if (tag === 'scroll-view') {
      recordScroll(templateId, {
        left: Math.max(minLeft, x),
        top: Math.max(minTop, y),
        right: Math.min(maxRight, x + node.width),
        bottom: Math.min(maxBottom, y + node.height),
      })
    }
    const clipped = clip.top + clip.bottom + clip.left + clip.right > 0 ? clip : undefined
    const base = ids.idOf(templateId, occurrence) * 2
    const frame = { x, y, width: node.width, height: node.height, ...(clipped ? { clip: clipped } : {}) }

    if (tag === 'image') {
      const imageUrl = maskImages ? undefined : toSafeImageUrl(node.src)
      if (imageUrl !== undefined) {
        const radius = px(node['border-radius'])
        const borderWidth = node['border-top-style'] === 'none' ? 0 : px(node['border-top-width'])
        const borderColor = borderWidth > 0 ? toHexColor(node['border-top-color']) : undefined
        const mode = imageModeOf(node.mode)
        const shapeStyle = radius > 0 || opacity < 1
          ? { ...(radius > 0 ? { cornerRadius: radius } : {}), ...(opacity < 1 ? { opacity } : {}) }
          : undefined
        pushWireframe({
          id: base,
          type: 'image',
          ...frame,
          url: imageUrl,
          ...(mode ? { imageMode: mode } : {}),
          ...(shapeStyle ? { shapeStyle } : {}),
          ...(borderColor ? { border: { color: borderColor, width: borderWidth } } : {}),
        }, layer, zIndex)
      } else {
        pushWireframe({ id: base, type: 'placeholder', ...frame, label: PLACEHOLDER_LABELS.image }, layer, zIndex)
      }
      continue
    }

    if (tag !== undefined && PLACEHOLDER_LABELS[tag] !== undefined) {
      pushWireframe({ id: base, type: 'placeholder', ...frame, label: PLACEHOLDER_LABELS[tag] }, layer, zIndex)
      continue
    }

    const background = toHexColor(node['background-color']) ?? toGradientFallbackColor(node['background-image'])
    const borderWidth = node['border-top-style'] === 'none' ? 0 : px(node['border-top-width'])
    const borderColor = borderWidth > 0 ? toHexColor(node['border-top-color']) : undefined
    if (background !== undefined || borderColor !== undefined) {
      const radius = px(node['border-radius'])
      pushWireframe({
        id: base,
        type: 'shape',
        ...frame,
        shapeStyle: {
          ...(background ? { backgroundColor: background } : {}),
          ...(radius > 0 ? { cornerRadius: radius } : {}),
          ...(opacity < 1 ? { opacity } : {}),
        },
        ...(borderColor ? { border: { color: borderColor, width: borderWidth } } : {}),
      }, layer, zIndex)
      if (entries.length >= maxWireframes) {
        break
      }
    }

    const text = textOf(node, tag, privacy)
    if (text !== undefined && text !== '') {
      pushWireframe({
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
      }, layer, zIndex)
    }
  }
  if (hasNonZeroLayer) {
    entries.sort((a, b) => a.layer - b.layer || a.zIndex - b.zIndex)
  }
  return { width: viewport.width, height: viewport.height, wireframes: entries.map((e) => e.wireframe) }
}

export interface WireframeMutations {
  adds: Array<{ previousId?: number; wireframe: Wireframe }>
  removes: Array<{ id: number }>
  updates: Wireframe[]
}

/** Bitmask of optional fields set on a wireframe, avoiding per-frame key sorting and string allocation. */
function fieldMask(w: Wireframe): number {
  let maskBits = 0
  if (w.clip !== undefined) maskBits |= 1 << 0
  if (w.shapeStyle !== undefined) {
    maskBits |= 1 << 1
    if (w.shapeStyle.backgroundColor !== undefined) maskBits |= 1 << 2
    if (w.shapeStyle.cornerRadius !== undefined) maskBits |= 1 << 3
    if (w.shapeStyle.opacity !== undefined) maskBits |= 1 << 4
  }
  if (w.border !== undefined) maskBits |= 1 << 5
  if (w.text !== undefined) maskBits |= 1 << 6
  if (w.textStyle !== undefined) maskBits |= 1 << 7
  if (w.textPosition !== undefined) {
    maskBits |= 1 << 8
    if (w.textPosition.padding !== undefined) maskBits |= 1 << 9
  }
  if (w.label !== undefined) maskBits |= 1 << 10
  if (w.url !== undefined) maskBits |= 1 << 11
  if (w.imageMode !== undefined) maskBits |= 1 << 12
  return maskBits
}

/** Direct field-by-field comparison so diffing allocates no temporary JSON strings. */
function wireframesEqual(a: Wireframe, b: Wireframe): boolean {
  if (
    a.id !== b.id ||
    a.type !== b.type ||
    a.x !== b.x ||
    a.y !== b.y ||
    a.width !== b.width ||
    a.height !== b.height ||
    a.text !== b.text ||
    a.label !== b.label ||
    a.url !== b.url ||
    a.imageMode !== b.imageMode
  ) {
    return false
  }
  if (a.clip !== b.clip) {
    if (!a.clip || !b.clip ||
      a.clip.top !== b.clip.top || a.clip.bottom !== b.clip.bottom ||
      a.clip.left !== b.clip.left || a.clip.right !== b.clip.right) {
      return false
    }
  }
  if (a.shapeStyle !== b.shapeStyle) {
    if (!a.shapeStyle || !b.shapeStyle ||
      a.shapeStyle.backgroundColor !== b.shapeStyle.backgroundColor ||
      a.shapeStyle.cornerRadius !== b.shapeStyle.cornerRadius ||
      a.shapeStyle.opacity !== b.shapeStyle.opacity) {
      return false
    }
  }
  if (a.border !== b.border) {
    if (!a.border || !b.border || a.border.color !== b.border.color || a.border.width !== b.border.width) {
      return false
    }
  }
  if (a.textStyle !== b.textStyle) {
    if (!a.textStyle || !b.textStyle ||
      a.textStyle.family !== b.textStyle.family ||
      a.textStyle.size !== b.textStyle.size ||
      a.textStyle.color !== b.textStyle.color) {
      return false
    }
  }
  if (a.textPosition !== b.textPosition) {
    if (!a.textPosition || !b.textPosition ||
      a.textPosition.alignment.horizontal !== b.textPosition.alignment.horizontal ||
      a.textPosition.alignment.vertical !== b.textPosition.alignment.vertical) {
      return false
    }
    const ap = a.textPosition.padding
    const bp = b.textPosition.padding
    if (ap !== bp) {
      if (!ap || !bp ||
        ap.top !== bp.top || ap.bottom !== bp.bottom ||
        ap.left !== bp.left || ap.right !== bp.right) {
        return false
      }
    }
  }
  return true
}

/**
 * What changed from `before` to `after`. An update only carries the fields it sets, so a
 * wireframe that lost a field (a border, a clip, a background) or changed type is removed
 * and added again, as is one that moved in the stacking order; one that only changed values
 * is sent whole.
 */
export function diffWireframes(before: Wireframe[], after: Wireframe[]): WireframeMutations | undefined {
  const previous = new Map(before.map((w) => [w.id, w]))
  const kept = new Set(after.map((w) => w.id))
  const sharedBefore = before.filter((w) => kept.has(w.id)).map((w) => w.id)
  const sharedAfter = after.filter((w) => previous.has(w.id)).map((w) => w.id)
  const moved = new Set<number>(after.filter((w) => {
    const old = previous.get(w.id)
    return old !== undefined && (old.type !== w.type || fieldMask(old) !== fieldMask(w))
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
    } else if (!wireframesEqual(old, w)) {
      updates.push(w)
    }
    previousId = w.id
  }
  if (adds.length === 0 && removes.length === 0 && updates.length === 0) {
    return undefined
  }
  return { adds, removes, updates }
}
