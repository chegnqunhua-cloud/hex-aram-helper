import { contextBridge, ipcRenderer } from 'electron'
import type {
  AiCoachConfig,
  AppDiagnostics,
  AugmentCatalogRow,
  CalibrationProfile,
  CatalogHeroRow,
  CloudGameDetail,
  CloudSyncResult,
  DamageFieldProbe,
  FreezeCapturePayload,
  HeroCatalogSummary,
  HistoryOverviewPayload,
  MatchRecord,
  OverlayPayload,
  PlayerProfilePayload,
  SelectedAugmentRef,
  UiSettings,
  UpdateCheckResult,
  UpdateConfig
} from '../shared/types'

export interface HexBridgeApi {
  getDiagnostics: () => Promise<AppDiagnostics>
  getCatalogIndex: () => Promise<CatalogHeroRow[]>
  getAugmentIndex: () => Promise<AugmentCatalogRow[]>
  getHeroDetail: (heroId: string) => Promise<HeroCatalogSummary | null>
  updateUiSettings: (partial: Partial<UiSettings>) => Promise<UiSettings>
  minimizeWindow: () => void
  toggleMaximizeWindow: () => void
  closeWindowToTray: () => void
  quitApp: () => Promise<void>
  openLogsDir: () => Promise<{ ok: boolean; path: string }>
  checkUpdates: (overrideUrl?: string) => Promise<UpdateCheckResult>
  saveUpdateConfig: (cfg: UpdateConfig) => Promise<{ ok: boolean; manifestUrl: string; error?: string }>
  openDownloadUrl: (url: string) => Promise<{ ok: boolean; error?: string }>
  getHistoryOverview: () => Promise<HistoryOverviewPayload>
  setMatchResult: (matchId: string, result: MatchRecord['result']) => Promise<HistoryOverviewPayload>
  deleteMatchRecord: (matchId: string) => Promise<HistoryOverviewPayload>
  seedSampleMatch: () => Promise<HistoryOverviewPayload>
  buildReviewPrompt: (scope: 'single' | 'recent', matchId?: string) => Promise<{ prompt: string }>
  runAiReview: (
    scope: 'single' | 'recent',
    matchId?: string
  ) => Promise<{ ok: boolean; content?: string; error?: string; overview?: HistoryOverviewPayload }>
  getAiConfig: () => Promise<AiCoachConfig>
  saveAiConfig: (cfg: Partial<AiCoachConfig>) => Promise<AiCoachConfig>
  syncCloudHistory: () => Promise<CloudSyncResult>
  probeDamageFields: () => Promise<DamageFieldProbe>
  getSelfProfile: () => Promise<PlayerProfilePayload>
  getPlayerProfile: (query: { puuid?: string; name?: string }) => Promise<PlayerProfilePayload>
  getCloudGameDetail: (gameId: number) => Promise<{ ok: boolean; detail?: CloudGameDetail; error?: string }>
  onHistoryUpdated: (cb: (overview: HistoryOverviewPayload) => void) => () => void
  simulateOverlay: (slotCount: 3 | 4, heroId?: string) => Promise<OverlayPayload>
  simulateShopOverlay: (heroId?: string) => Promise<OverlayPayload | null>
  simulateChampSelectOverlay: (heroId?: string) => Promise<OverlayPayload>
  toggleSelectedAugment: (augmentId: string, round?: number) => Promise<SelectedAugmentRef[]>
  clearSelectedAugments: () => Promise<SelectedAugmentRef[]>
  hideOverlay: () => Promise<void>
  manualRecognize: () => Promise<void>
  toggleMinimalOverlay: () => Promise<boolean>
  setOverlayInteractive: (interactive: boolean) => void
  getCurrentOverlay: () => Promise<OverlayPayload | null>
  openCalibration: () => Promise<{ ok: boolean; message?: string }>
  getFrozenCapture: () => Promise<FreezeCapturePayload | null>
  pickCalibrationImage: () => Promise<FreezeCapturePayload | null>
  saveCalibrationProfile: (
    profile: CalibrationProfile,
    sampleImageB64?: string
  ) => Promise<{ ok: boolean; message?: string }>
  closeCalibrationWindow: () => Promise<void>
  recognizeOfflineImage: (heroId?: string) => Promise<{ ok: boolean; message: string }>
  saveUserAlias: (rawText: string, augmentId: string) => Promise<{ ok: boolean }>
  onDiagUpdate: (cb: (diag: AppDiagnostics) => void) => () => void
  onDiagNotice: (cb: (msg: string) => void) => () => void
  onOverlayUpdate: (cb: (payload: OverlayPayload) => void) => () => void
  onCalibrationData: (cb: (data: FreezeCapturePayload) => void) => () => void
}

const api: HexBridgeApi = {
  getDiagnostics: () => ipcRenderer.invoke('app:get-diagnostics'),
  getCatalogIndex: () => ipcRenderer.invoke('app:get-catalog-index'),
  getAugmentIndex: () => ipcRenderer.invoke('app:get-augment-index'),
  getHeroDetail: (heroId) => ipcRenderer.invoke('app:get-hero-detail', heroId),
  updateUiSettings: (partial) => ipcRenderer.invoke('app:update-ui-settings', partial),
  minimizeWindow: () => ipcRenderer.send('window:minimize'),
  toggleMaximizeWindow: () => ipcRenderer.send('window:toggle-maximize'),
  closeWindowToTray: () => ipcRenderer.send('window:close'),
  quitApp: () => ipcRenderer.invoke('app:quit'),
  openLogsDir: () => ipcRenderer.invoke('app:open-logs-dir'),
  checkUpdates: (overrideUrl) => ipcRenderer.invoke('app:check-updates', overrideUrl),
  saveUpdateConfig: (cfg) => ipcRenderer.invoke('app:save-update-config', cfg),
  openDownloadUrl: (url) => ipcRenderer.invoke('app:open-download-url', url),
  getHistoryOverview: () => ipcRenderer.invoke('history:get-overview'),
  setMatchResult: (matchId, result) => ipcRenderer.invoke('history:set-result', matchId, result),
  deleteMatchRecord: (matchId) => ipcRenderer.invoke('history:delete', matchId),
  seedSampleMatch: () => ipcRenderer.invoke('history:seed-sample'),
  buildReviewPrompt: (scope, matchId) => ipcRenderer.invoke('history:build-prompt', scope, matchId),
  runAiReview: (scope, matchId) => ipcRenderer.invoke('history:run-ai-review', scope, matchId),
  getAiConfig: () => ipcRenderer.invoke('ai:get-config'),
  saveAiConfig: (cfg) => ipcRenderer.invoke('ai:save-config', cfg),
  syncCloudHistory: () => ipcRenderer.invoke('history:sync-cloud'),
  probeDamageFields: () => ipcRenderer.invoke('diag:probe-damage-fields'),
  getSelfProfile: () => ipcRenderer.invoke('lcu:get-self-profile'),
  getPlayerProfile: (query) => ipcRenderer.invoke('lcu:get-player-profile', query),
  getCloudGameDetail: (gameId) => ipcRenderer.invoke('lcu:get-game-detail', gameId),
  onHistoryUpdated: (cb) => {
    const listener = (_event: Electron.IpcRendererEvent, data: HistoryOverviewPayload) => cb(data)
    ipcRenderer.on('history:updated', listener)
    return () => ipcRenderer.removeListener('history:updated', listener)
  },
  simulateOverlay: (slotCount, heroId) => ipcRenderer.invoke('overlay:simulate', slotCount, heroId),
  simulateShopOverlay: (heroId) => ipcRenderer.invoke('overlay:simulate-shop', heroId),
  simulateChampSelectOverlay: (heroId) => ipcRenderer.invoke('overlay:simulate-champ-select', heroId),
  toggleSelectedAugment: (augmentId, round) => ipcRenderer.invoke('match:toggle-selected-augment', augmentId, round),
  clearSelectedAugments: () => ipcRenderer.invoke('match:clear-selected-augments'),
  hideOverlay: () => ipcRenderer.invoke('overlay:hide'),
  manualRecognize: () => ipcRenderer.invoke('overlay:manual-recognize'),
  toggleMinimalOverlay: () => ipcRenderer.invoke('overlay:toggle-minimal'),
  setOverlayInteractive: (interactive) => ipcRenderer.send('overlay:set-interactive', interactive),
  getCurrentOverlay: () => ipcRenderer.invoke('overlay:get-current'),
  openCalibration: () => ipcRenderer.invoke('calibration:open'),
  getFrozenCapture: () => ipcRenderer.invoke('calibration:get-frozen'),
  pickCalibrationImage: () => ipcRenderer.invoke('calibration:pick-image'),
  saveCalibrationProfile: (profile, sampleImageB64) =>
    ipcRenderer.invoke('calibration:save-profile', profile, sampleImageB64),
  closeCalibrationWindow: () => ipcRenderer.invoke('calibration:close'),
  recognizeOfflineImage: (heroId) => ipcRenderer.invoke('ocr:recognize-offline-image', heroId),
  saveUserAlias: (rawText, augmentId) => ipcRenderer.invoke('ocr:save-user-alias', rawText, augmentId),
  onDiagUpdate: (cb) => {
    const listener = (_event: Electron.IpcRendererEvent, data: AppDiagnostics) => cb(data)
    ipcRenderer.on('diag:update', listener)
    return () => ipcRenderer.removeListener('diag:update', listener)
  },
  onDiagNotice: (cb) => {
    const listener = (_event: Electron.IpcRendererEvent, msg: string) => cb(msg)
    ipcRenderer.on('diag:notice', listener)
    return () => ipcRenderer.removeListener('diag:notice', listener)
  },
  onOverlayUpdate: (cb) => {
    const listener = (_event: Electron.IpcRendererEvent, data: OverlayPayload) => cb(data)
    ipcRenderer.on('overlay:update', listener)
    return () => ipcRenderer.removeListener('overlay:update', listener)
  },
  onCalibrationData: (cb) => {
    const listener = (_event: Electron.IpcRendererEvent, data: FreezeCapturePayload) => cb(data)
    ipcRenderer.on('calibration:data', listener)
    return () => ipcRenderer.removeListener('calibration:data', listener)
  }
}

contextBridge.exposeInMainWorld('hexApi', api)
