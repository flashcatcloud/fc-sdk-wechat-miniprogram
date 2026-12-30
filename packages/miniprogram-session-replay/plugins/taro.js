'use strict'

const { markWxml } = require('../bin/markWxml')
const { normalizeAssetPath, shouldMarkWxml } = require('./filter')

// Taro 4 compiles page/component elements into shared templates (`base.wxml`, `comp.wxml`);
// keep them marked even when `options.pages` filters individual pages.
const TARO_SHARED_TEMPLATES = ['base.wxml', 'comp.wxml']

/**
 * Taro 4 build plugin that marks generated WeChat Mini Program WXML assets automatically.
 *
 * Usage in `config/index.ts`:
 *   plugins: [[require.resolve('@flashcatcloud/miniprogram-session-replay/plugins/taro'), {}]]
 */
module.exports = function flashcatReplayTaroPlugin(ctx, pluginOpts) {
  const options = pluginOpts && typeof pluginOpts === 'object' ? pluginOpts : {}
  ctx.modifyBuildAssets(({ assets }) => {
    const platform = ctx.runOpts?.options?.platform || process.env.TARO_ENV
    if (platform && platform !== 'weapp') {
      return
    }
    for (const fileName of Object.keys(assets)) {
      if (!shouldMarkWxml(fileName, options, TARO_SHARED_TEMPLATES)) continue
      const asset = assets[fileName]
      if (!asset || typeof asset.source !== 'function') continue
      const raw = asset.source()
      const source = typeof raw === 'string'
        ? raw
        : raw instanceof Uint8Array
          ? Buffer.from(raw).toString('utf8')
          : undefined
      if (source === undefined) continue
      const marked = markWxml(source, normalizeAssetPath(fileName))
      if (marked !== source) {
        const buf = Buffer.from(marked, 'utf8')
        assets[fileName] = {
          source: () => marked,
          buffer: () => buf,
          size: () => buf.length,
          map: () => null,
          sourceAndMap: () => ({ source: marked, map: null }),
          updateHash: (hash) => {
            hash.update(buf)
          },
        }
      }
    }
  })
}
