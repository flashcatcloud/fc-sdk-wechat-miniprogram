export interface FlashcatReplayPluginOptions {
  /** Optional list of page routes without `.wxml` (e.g. `['pages/index/index']`). Marks all WXML files when omitted. */
  pages?: string[]
  /** Optional path prefixes to skip (e.g. `['components/ignored/']`). */
  exclude?: string[]
}

declare function flashcatReplayTaroPlugin(ctx: any, pluginOpts?: FlashcatReplayPluginOptions): void
export = flashcatReplayTaroPlugin
