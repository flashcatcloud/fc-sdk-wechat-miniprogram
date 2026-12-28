'use strict'

function normalizeAssetPath(fileName) {
  return String(fileName).replace(/\\/g, '/').replace(/^\/+/, '')
}

function stripWxmlExt(filePath) {
  return filePath.endsWith('.wxml') ? filePath.slice(0, -5) : filePath
}

function shouldMarkWxml(fileName, options, sharedFiles = []) {
  if (!fileName.endsWith('.wxml')) return false
  const normalized = normalizeAssetPath(fileName)
  if (
    Array.isArray(options.exclude) &&
    options.exclude.some((prefix) => normalized.startsWith(normalizeAssetPath(prefix)))
  ) {
    return false
  }
  if (Array.isArray(options.pages) && options.pages.length > 0) {
    if (sharedFiles.includes(normalized)) return true
    const withoutExt = stripWxmlExt(normalized)
    return options.pages.some((page) => stripWxmlExt(normalizeAssetPath(page)) === withoutExt)
  }
  return true
}

module.exports = { normalizeAssetPath, shouldMarkWxml }
