export interface FlashcatReplayPluginOptions {
  /** Optional list of page routes without `.wxml` (e.g. `['pages/index/index']`). Marks all WXML files when omitted. */
  pages?: string[]
  /** Optional path prefixes to skip (e.g. `['components/ignored/']`). */
  exclude?: string[]
}

export interface ViteLikePlugin {
  name: string
  enforce?: 'pre' | 'post'
  generateBundle: (outputOptions: unknown, bundle: Record<string, any>) => void
}

export declare function flashcatReplayVitePlugin(options?: FlashcatReplayPluginOptions): ViteLikePlugin
export default flashcatReplayVitePlugin
