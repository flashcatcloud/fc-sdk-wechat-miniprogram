'use strict'

/**
 * Marks WXML so Session Replay can see it. Every element gets:
 * - the class `fc-r`, so a selector query finds it;
 * - `data-fci`, an id for this spot in the template, so the same node is recognised
 *   from one capture to the next;
 * - `data-fct`, a copy of its content, when that content is only text (a selector query
 *   cannot read text);
 * - `data-fcn`, its tag, for media, input, and scroll-view elements the replay handles specially;
 * - `mark:fcsv` on `scroll-view`, so descendants inherit its clip boundary without extra queries;
 * - `capture-bind:tap="__fcReplayTap"` on top-level elements, so taps on unclickable areas are recorded.
 */

const crypto = require('crypto')

const MARK_CLASS = 'fc-r'
// Not rendered as elements of their own.
const SKIP = new Set(['block', 'template', 'import', 'include', 'wxs', 'slot'])
const NAMED = new Set([
  'image', 'video', 'canvas', 'map', 'camera', 'live-player', 'live-pusher', 'web-view',
  'input', 'textarea', 'scroll-view',
])
// Built-in WeChat tags containing `-` must not be treated as custom components
// (e.g. `cover-view` forbids nested `<text>` children).
const BUILTIN_HYPHENATED = new Set([
  'scroll-view', 'swiper-item', 'cover-view', 'cover-image', 'rich-text', 'movable-area', 'movable-view',
  'checkbox-group', 'radio-group', 'picker-view', 'picker-view-column', 'page-container',
  'page-meta', 'navigation-bar', 'share-element', 'root-portal', 'match-media',
  'live-player', 'live-pusher', 'open-data', 'web-view', 'official-account',
  'functional-page-navigator', 'ad-custom', 'voip-room', 'grid-view', 'list-view',
  'sticky-header', 'sticky-section', 'grid-builder', 'list-builder', 'draggable-sheet',
  'nested-scroll-header', 'nested-scroll-body', 'open-container', 'keyboard-accessory',
  'channel-live', 'channel-video', 'store-product', 'store-coupon', 'store-gift',
  'store-home', 'store-setting',
])

/**
 * Collapses newlines and surrounding whitespace outside `{{ }}` so wrapping slotted text in
 * `<text>` does not introduce literal line breaks (WeChat `<text>` preserves `\n`).
 */
function normalizeSlotText(raw) {
  let out = ''
  let i = 0
  while (i < raw.length) {
    const open = raw.indexOf('{{', i)
    if (open === -1) {
      out += raw.slice(i).replace(/\s+/g, ' ')
      break
    }
    out += raw.slice(i, open).replace(/\s+/g, ' ')
    const close = mustacheEnd(raw, open)
    if (close === -1) {
      out += raw.slice(open)
      break
    }
    out += raw.slice(open, close)
    i = close
  }
  return out.trim()
}

/** Index just past the `}}` that closes the mustache opened at `start`, tracking nested braces and string literals. */
function mustacheEnd(source, start) {
  let quote = null
  let braceDepth = 0
  for (let i = start + 2; i < source.length; i++) {
    const c = source[i]
    if (quote) {
      if (c === '\\') {
        i++
      } else if (c === quote) {
        quote = null
      }
    } else if (c === '"' || c === "'") {
      quote = c
    } else if (c === '{') {
      braceDepth++
    } else if (c === '}') {
      if (braceDepth > 0) {
        braceDepth--
      } else if (source[i + 1] === '}') {
        return i + 2
      }
    }
  }
  return -1
}

/** Index just past the `>` that closes the tag opened at `start`, skipping quotes and `{{ }}`. */
function tagEnd(source, start) {
  let quote = null
  for (let i = start; i < source.length; i++) {
    const c = source[i]
    if (c === '{' && source[i + 1] === '{') {
      const close = mustacheEnd(source, i)
      if (close === -1) return -1
      i = close - 1
    } else if (quote) {
      if (c === quote) quote = null
    } else if (c === '"' || c === "'") {
      quote = c
    } else if (c === '>') {
      return i + 1
    }
  }
  return -1
}

/** Index just past the value that starts with the quote at `start`, skipping `{{ }}`. */
function valueEnd(source, start) {
  const quote = source[start]
  for (let i = start + 1; i < source.length; i++) {
    if (source[i] === '{' && source[i + 1] === '{') {
      const close = mustacheEnd(source, i)
      if (close === -1) return -1
      i = close - 1
    } else if (source[i] === quote) {
      return i + 1
    }
  }
  return -1
}

/** Appends the mark to the element's own `class` attribute, or adds one. */
function addClass(attributes) {
  const attribute = /\s*([^\s=]+)\s*(=\s*)?/g
  let m
  while ((m = attribute.exec(attributes))) {
    if (!m[2]) continue
    const start = m.index + m[0].length
    const quoted = attributes[start] === '"' || attributes[start] === "'"
    const end = quoted ? valueEnd(attributes, start) : attributes.slice(start).search(/\s|$/) + start
    if (end === -1) break
    if (m[1] === 'class') {
      if (quoted) {
        return `${attributes.slice(0, end - 1)} ${MARK_CLASS}${attributes.slice(end - 1)}`
      }
      return `${attributes.slice(0, start)}"${attributes.slice(start, end)} ${MARK_CLASS}"${attributes.slice(end)}`
    }
    attribute.lastIndex = end
  }
  return `${attributes} class="${MARK_CLASS}"`
}

function isCustomComponent(tag) {
  return tag.includes('-') && !BUILTIN_HYPHENATED.has(tag)
}

/**
 * Extracts text if the element opened just before `start` contains only text (and optional
 * comments) up to its own closing tag. Returns `{ text, closeIndex }` or null when child
 * elements are present so text is not duplicated over child boxes.
 */
function extractTextOnly(source, start, tag) {
  let out = ''
  let i = start
  while (i < source.length) {
    if (source[i] === '{' && source[i + 1] === '{') {
      const close = mustacheEnd(source, i)
      if (close === -1) return null
      out += source.slice(i, close)
      i = close
      continue
    }
    if (source[i] === '<') {
      if (source.startsWith('<!--', i)) {
        const close = source.indexOf('-->', i + 4)
        if (close === -1) return null
        i = close + 3
        continue
      }
      if (source.startsWith(`</${tag}`, i)) {
        const after = source[i + 2 + tag.length]
        if (after === '>' || /\s/.test(after || '')) {
          return { text: out, closeIndex: i }
        }
      }
      if (/[a-zA-Z/]/.test(source[i + 1] || '')) {
        return null
      }
    }
    out += source[i]
    i++
  }
  return null
}

/** Rewrites double-quoted JS string literals inside a WXML expression to single quotes. */
function doubleToSingleStrings(expr) {
  let out = ''
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i]
    if (c === "'") {
      out += c
      for (i++; i < expr.length; i++) {
        out += expr[i]
        if (expr[i] === '\\' && i + 1 < expr.length) {
          out += expr[++i]
        } else if (expr[i] === "'") {
          break
        }
      }
    } else if (c === '"') {
      out += "'"
      let closed = false
      for (i++; i < expr.length; i++) {
        const ch = expr[i]
        if (ch === '\\' && i + 1 < expr.length) {
          const next = expr[++i]
          out += next === '"' ? '"' : `\\${next}`
        } else if (ch === '"') {
          out += "'"
          closed = true
          break
        } else if (ch === "'") {
          out += "\\'"
        } else {
          out += ch
        }
      }
      if (!closed) return null
    } else {
      out += c
    }
  }
  return out.includes('"') ? null : out
}

/** Formats `data-fct` safely regardless of quotes inside static text or `{{ }}` expressions. */
function formatTextAttribute(rawText) {
  const text = normalizeSlotText(rawText)
  if (!text) return ''
  if (!text.includes('"')) return ` data-fct="${text}"`
  if (!text.includes("'")) return ` data-fct='${text}'`

  let rewritten = ''
  let i = 0
  while (i < text.length) {
    const open = text.indexOf('{{', i)
    if (open === -1) {
      rewritten += text.slice(i).replace(/"/g, '&quot;')
      break
    }
    rewritten += text.slice(i, open).replace(/"/g, '&quot;')
    const close = mustacheEnd(text, open)
    if (close === -1) return ''
    const expr = doubleToSingleStrings(text.slice(open + 2, close - 2))
    if (expr === null) return ''
    rewritten += `{{${expr}}}`
    i = close
  }
  return ` data-fct="${rewritten}"`
}

/**
 * Returns the marked source. `fileKey` makes template ids unique across files. Source that is
 * already marked comes back unchanged.
 */
function markWxml(source, fileKey) {
  if (source.replace(/<!--[\s\S]*?-->/g, '').includes('data-fci=')) return source
  const prefix = crypto.createHash('sha1').update(fileKey).digest('hex').slice(0, 6)
  let out = ''
  let i = 0
  let counter = 0
  let depth = 0
  let coverViewDepth = 0
  const scrollStack = []
  while (i < source.length) {
    const lt = source.indexOf('<', i)
    const mustache = source.indexOf('{{', i)
    if (mustache !== -1 && (lt === -1 || mustache < lt)) {
      const close = mustacheEnd(source, mustache)
      if (close === -1) {
        out += source.slice(i)
        break
      }
      out += source.slice(i, close)
      i = close
      continue
    }
    if (lt === -1) {
      out += source.slice(i)
      break
    }
    out += source.slice(i, lt)
    if (source.startsWith('<!--', lt)) {
      const close = source.indexOf('-->', lt + 4)
      const end = close === -1 ? source.length : close + 3
      out += source.slice(lt, end)
      i = end
      continue
    }
    if (!/[a-zA-Z/]/.test(source[lt + 1] || '')) {
      // A bare `<` in text, like `a < b`.
      out += '<'
      i = lt + 1
      continue
    }
    const closeMatch = /^<\/([a-zA-Z][\w-]*)\s*>/.exec(source.slice(lt, lt + 64))
    if (closeMatch) {
      const closeTag = closeMatch[1]
      if ((!SKIP.has(closeTag) || closeTag === 'template') && depth > 0) {
        depth--
      }
      if (closeTag === 'scroll-view' && scrollStack.length > 0) {
        scrollStack.pop()
      }
      if (closeTag === 'cover-view' && coverViewDepth > 0) {
        coverViewDepth--
      }
      out += closeMatch[0]
      i = lt + closeMatch[0].length
      continue
    }
    const nameMatch = /^<([a-zA-Z][\w-]*)/.exec(source.slice(lt, lt + 64))
    const end = nameMatch ? tagEnd(source, lt + nameMatch[0].length) : -1
    if (!nameMatch || end === -1) {
      // Something we do not understand: copy it untouched.
      const gt = source.indexOf('>', lt)
      const stop = gt === -1 ? source.length : gt + 1
      out += source.slice(lt, stop)
      i = stop
      continue
    }
    const tag = nameMatch[1]
    const selfClosing = source[end - 2] === '/'
    let attributes = source.slice(lt + nameMatch[0].length, selfClosing ? end - 2 : end - 1)
    if (tag === 'template' && !selfClosing) {
      // Count <template> in depth so elements inside reusable templates (e.g. Taro base.wxml)
      // do not each receive capture-bind:tap and flood logic-layer IPC on every tap.
      depth++
    } else if (tag === 'block' && !selfClosing && coverViewDepth === 0 && attributes.trim() === '') {
      // Taro renders every text node via `<template name="tmpl_0_9"><block>{{i.v}}</block></template>`.
      // Promote unattributed text-only `<block>` wrappers to marked `<text>` (outside `<cover-view>`)
      // so selector queries can read text content and bounding boxes.
      const extracted = extractTextOnly(source, end, 'block')
      if (extracted !== null) {
        const textAttr = formatTextAttribute(extracted.text)
        if (textAttr !== '') {
          const textFci = `${prefix}-${counter++}`
          const closeEnd = source.indexOf('>', extracted.closeIndex)
          if (closeEnd !== -1) {
            const blockContent = normalizeSlotText(extracted.text)
            out += `<text class="${MARK_CLASS}" data-fci="${textFci}"${textAttr}>${blockContent}</text>`
            i = closeEnd + 1
            continue
          }
        }
      }
    } else if (!SKIP.has(tag)) {
      const fci = `${prefix}-${counter++}`
      attributes = addClass(attributes)
      attributes += ` data-fci="${fci}"`
      if (NAMED.has(tag)) attributes += ` data-fcn="${tag}"`
      if (tag === 'scroll-view') {
        attributes += ` mark:fcsv="${fci}"`
        if (scrollStack.length > 0) {
          attributes += ` data-fcp="${scrollStack[scrollStack.length - 1]}"`
        }
        if (!selfClosing) {
          scrollStack.push(fci)
        }
      }
      if (tag === 'cover-view' && !selfClosing) {
        coverViewDepth++
      }
      if (depth === 0 && !/\bcapture-(?:bind|catch|mut-bind):?tap\b/.test(attributes)) {
        attributes += ' capture-bind:tap="__fcReplayTap"'
      }
      let wrappedSlotText = null
      if (!selfClosing) {
        const extracted = extractTextOnly(source, end, tag)
        if (extracted !== null) {
          const textAttr = formatTextAttribute(extracted.text)
          if (textAttr !== '') {
            if (isCustomComponent(tag) && coverViewDepth === 0) {
              // Custom components with `virtualHost: true` (e.g. UI library buttons) erase their
              // host node from the render tree, so `data-fct` on the host is never returned by
              // selector queries. Wrapping slotted text in `<text>` keeps it visible inside `<slot>`.
              const textFci = `${prefix}-${counter++}`
              const slotContent = normalizeSlotText(extracted.text)
              wrappedSlotText = {
                markup: `<text class="${MARK_CLASS}" data-fci="${textFci}"${textAttr}>${slotContent}</text>`,
                closeIndex: extracted.closeIndex,
              }
            } else {
              attributes += textAttr
            }
          }
        }
        depth++
      }
      out += `<${tag}${attributes}${selfClosing ? '/>' : '>'}`
      if (wrappedSlotText) {
        out += wrappedSlotText.markup
        i = wrappedSlotText.closeIndex
      } else {
        i = end
      }
      continue
    }
    out += `<${tag}${attributes}${selfClosing ? '/>' : '>'}`
    i = end
    if (tag === 'wxs' && !selfClosing) {
      // Inline script: copy it as it is, up to its closing tag.
      const close = source.indexOf('</wxs>', i)
      const stop = close === -1 ? source.length : close
      out += source.slice(i, stop)
      i = stop
    }
  }
  return out
}

module.exports = { markWxml, MARK_CLASS }
