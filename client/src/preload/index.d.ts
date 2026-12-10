import type { HexBridgeApi } from './index'

declare global {
  interface Window {
    hexApi: HexBridgeApi
  }
}
