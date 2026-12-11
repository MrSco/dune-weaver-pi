export * from './types'
export * from './statusPoller'
export * from './thrRenderer'
export * from './directTransport'
export * from './slotPattern'

import { DirectBoardTransport } from './directTransport'
import { detectTransportMode, getInitialDirectBoardUrl } from './types'

export const directTransport = new DirectBoardTransport(getInitialDirectBoardUrl())

export function isDirectBoardMode(): boolean {
  return detectTransportMode() === 'direct'
}
