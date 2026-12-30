'use strict'

function normalizeAssetPath(fileName) {
  return String(fileName).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
}

function stripWxmlExt(filePath) {
  return filePath.replace(/\.wxml$/i, '')
}

function matchesPattern(filePath, pattern) {
  const normalized = stripWxmlExt(normalizeAssetPath(pattern)).replace(/\/+$/, '')
  if (!normalized) return false
  const withoutExt = stripWxmlExt(filePath)
  return withoutExt === normalized || withoutExt.startsWith(`${normalized}/`)
}

function shouldMarkWxml(fileName, options, sharedFiles = []) {
  if (!fileName.endsWith('.wxml')) return false
  const normalized = normalizeAssetPath(fileName)
  if (Array.isArray(options.exclude) && options.exclude.some((pattern) => matchesPattern(normalized, pattern))) {
    return false
  }
  if (Array.isArray(options.pages) && options.pages.length > 0) {
    if (sharedFiles.includes(normalized)) return true
    return options.pages.some((pattern) => matchesPattern(normalized, pattern))
  }
  return true
}

module.exports = { normalizeAssetPath, shouldMarkWxml }
