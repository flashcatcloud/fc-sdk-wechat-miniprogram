import { makeSessionReplayPublicApi } from './sessionReplay'

export const flashcatSessionReplay = makeSessionReplayPublicApi()

export { makeSessionReplayPublicApi } from './sessionReplay'
export type { SessionReplayInitConfiguration, SessionReplayPublicApi } from './sessionReplay'
export type { TextAndInputPrivacy } from './domain/wireframes'
