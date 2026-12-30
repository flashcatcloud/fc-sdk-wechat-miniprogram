'use strict'

const { markWxml } = require('../bin/markWxml')
const { normalizeAssetPath, shouldMarkWxml } = require('./filter')

/**
 * Vite / uni-app Vue 3 plugin that marks emitted `.wxml` assets automatically.
 *
 * Usage in `vite.config.ts`:
 *   import { flashcatReplayVitePlugin } from '@flashcatcloud/miniprogram-session-replay/plugins/vite'
 *   export default defineConfig({ plugins: [uni(), flashcatReplayVitePlugin()] })
 */
function flashcatReplayVitePlugin(pluginOpts) {
  const options = pluginOpts && typeof pluginOpts === 'object' ? pluginOpts : {}
  return {
    name: 'flashcat-miniprogram-replay',
    enforce: 'post',
    generateBundle(_outputOptions, bundle) {
      for (const fileName of Object.keys(bundle)) {
        if (!shouldMarkWxml(fileName, options)) continue
        const entry = bundle[fileName]
        if (!entry || entry.type !== 'asset') continue
        const raw = entry.source
        const source = typeof raw === 'string'
          ? raw
          : raw instanceof Uint8Array
            ? Buffer.from(raw).toString('utf8')
            : undefined
        if (source === undefined) continue
        const marked = markWxml(source, normalizeAssetPath(fileName))
        if (marked !== source) {
          entry.source = marked
        }
      }
    },
  }
}

module.exports = flashcatReplayVitePlugin
module.exports.flashcatReplayVitePlugin = flashcatReplayVitePlugin
module.exports.default = flashcatReplayVitePlugin
