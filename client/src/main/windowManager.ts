import { join } from 'path'
import { app, BrowserWindow, globalShortcut, Menu, nativeImage, screen, session, Tray } from 'electron'

export interface WindowCallbacks {
  onToggleMinimal: () => void
  onManualRecognize: () => void
  onFreezeCalibrate: () => void
}

export interface TrayCallbacks {
  onShowMain: () => void
  onToggleOverlay: () => void
  onCalibrate: () => void
  onQuit: () => void
}

function createHextechTrayIcon(): Electron.NativeImage {
  const size = 32
  const buf = Buffer.alloc(size * size * 4)
  const cx = (size - 1) / 2
  const cy = (size - 1) / 2
  // Pointy-top hexagon distance metric: max(|dx| / 0.866, (0.5*|dx| + 0.866*|dy|) / 0.866)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = Math.abs(x - cx)
      const dy = Math.abs(y - cy)
      const hexDist = Math.max(dx / 0.866, (0.5 * dx + 0.866 * dy) / 0.866)
      const diamondDist = dx + dy
      const idx = (y * size + x) * 4

      let r = 0
      let g = 0
      let b = 0
      let a = 0

      if (hexDist <= 14.2) {
        if (hexDist >= 11.4) {
          // Hextech gold outer ring (#e8ba50)
          r = 232
          g = 186
          b = 80
          a = 255
        } else if (diamondDist <= 5.8) {
          // Bright center core (#ffe999)
          r = 255
          g = 233
          b = 153
          a = 255
        } else {
          // Deep obsidian-navy interior (#121d33)
          r = 18
          g = 29
          b = 51
          a = 255
        }
      }

      buf[idx] = b
      buf[idx + 1] = g
      buf[idx + 2] = r
      buf[idx + 3] = a
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size })
}

export class WindowManager {
  public mainWindow: BrowserWindow | null = null
  public overlayWindow: BrowserWindow | null = null
  public calibrationWindow: BrowserWindow | null = null
  public hotkeyConflicts: string[] = []
  private hoverDebounceTimer: NodeJS.Timeout | null = null
  private tray: Tray | null = null
  private forceQuit = false
  private notifiedTrayOnce = false
  private overlayVisible = false
  private lastOverlayLayoutKey = ''

  private hardenNavigation(win: BrowserWindow): void {
    const devOrigin = !app.isPackaged && process.env['ELECTRON_RENDERER_URL'] ? process.env['ELECTRON_RENDERER_URL'] : ''
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event, targetUrl) => {
      if (targetUrl.startsWith('file://')) return
      if (devOrigin && targetUrl.startsWith(devOrigin)) return
      event.preventDefault()
    })
  }

  public setupStrictCsp(): void {
    const isDev = !app.isPackaged && Boolean(process.env['ELECTRON_RENDERER_URL'])
    const connectSrc = isDev ? "'self' ws://localhost:* http://localhost:*" : "'none'"
    const cspHeader = `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: hex-asset:; connect-src ${connectSrc};`

    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          // Strict CSP: Renderer cannot contact 127.0.0.1 or external origins (SSOT via Main)
          'Content-Security-Policy': [cspHeader]
        }
      })
    })
  }

  public showMainWindow(): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return
    if (this.mainWindow.isMinimized()) this.mainWindow.restore()
    this.mainWindow.show()
    this.mainWindow.focus()
  }

  /**
   * 只置退出标记，不销毁窗口、也不再调 app.quit()。
   * 专供 app 的 before-quit 使用：那里本身就在退出流程里，再调 requestQuit()
   * 会走到它尾部的 app.quit()，形成 before-quit ↔ app.quit() 重入。
   */
  public markForceQuit(): void {
    this.forceQuit = true
  }

  public requestQuit(): void {
    this.forceQuit = true
    if (this.calibrationWindow && !this.calibrationWindow.isDestroyed()) {
      this.calibrationWindow.destroy()
    }
    if (this.overlayWindow && !this.overlayWindow.isDestroyed()) {
      this.overlayWindow.destroy()
    }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.destroy()
    }
    app.quit()
  }

  public createTray(callbacks: TrayCallbacks): void {
    if (this.tray && !this.tray.isDestroyed()) return
    const tray = new Tray(createHextechTrayIcon())
    tray.setToolTip('海克斯大乱斗本地决策助手（后台运行中）')
    const menu = Menu.buildFromTemplate([
      { label: '显示主界面', click: () => callbacks.onShowMain() },
      { label: '显隐浮窗 (F7)', click: () => callbacks.onToggleOverlay() },
      { label: '冻结截图校准 (Ctrl+Shift+F8)', click: () => callbacks.onCalibrate() },
      { type: 'separator' },
      { label: '退出助手', click: () => callbacks.onQuit() }
    ])
    tray.setContextMenu(menu)
    tray.on('double-click', () => callbacks.onShowMain())
    this.tray = tray
  }

  public minimizeMainWindow(): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.minimize()
    }
  }

  public toggleMaximizeMainWindow(): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return
    if (this.mainWindow.isMaximized()) {
      this.mainWindow.unmaximize()
    } else {
      this.mainWindow.maximize()
    }
  }

  public closeMainWindowToTray(): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.close()
    }
  }

  public createMainWindow(onMinimizedToTray?: () => void, initialTheme: 'light' | 'dark' = 'light'): BrowserWindow {
    const win = new BrowserWindow({
      width: 1240,
      height: 800,
      minWidth: 1000,
      minHeight: 650,
      frame: false,
      title: '海克斯大乱斗本地决策助手',
      // 与 editorial.css 的 --bg-canvas 保持一致，避免启动/重建窗口时闪旧色
      backgroundColor: initialTheme === 'dark' ? '#141210' : '#f4efe6',
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })

    this.hardenNavigation(win)
    // 首帧主题随 URL 同步传入，避免暗色用户冷启动先闪一帧浅色（CSP 禁止内联脚本）
    if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
      void win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}?theme=${initialTheme}`)
    } else {
      void win.loadFile(join(__dirname, '../renderer/index.html'), { query: { theme: initialTheme } })
    }

    win.on('close', (event) => {
      if (!this.forceQuit && this.tray) {
        event.preventDefault()
        win.hide()
        if (!this.notifiedTrayOnce) {
          this.notifiedTrayOnce = true
          onMinimizedToTray?.()
        }
      }
    })

    win.on('closed', () => {
      this.mainWindow = null
      if (this.overlayWindow && !this.overlayWindow.isDestroyed()) {
        this.overlayWindow.destroy()
      }
      if (this.calibrationWindow && !this.calibrationWindow.isDestroyed()) {
        this.calibrationWindow.destroy()
      }
      this.overlayWindow = null
      this.calibrationWindow = null
      if (this.forceQuit || !this.tray) {
        app.quit()
      }
    })
    this.mainWindow = win
    return win
  }

  private computeOverlayBounds(mode: 'augments' | 'shop' | 'champ_select', slotCount: 3 | 4): Electron.Rectangle {
    const bounds = screen.getPrimaryDisplay().bounds
    if (mode === 'champ_select') {
      const width = Math.round(bounds.width * 0.68)
      const height = Math.max(272, Math.round(bounds.height * 0.21))
      const x = bounds.x + Math.round((bounds.width - width) / 2)
      const y = bounds.y + Math.round(bounds.height * 0.012)
      return { x, y, width, height }
    }
    if (mode === 'shop') {
      const width = Math.round(bounds.width * 0.62)
      const height = Math.max(236, Math.round(bounds.height * 0.185))
      const x = bounds.x + Math.round((bounds.width - width) / 2)
      const y = bounds.y + Math.round(bounds.height * 0.012)
      return { x, y, width, height }
    }
    // Real 16:9 3-card outer span measured from 4K gameplay: x in [0.225, 0.775] (width = 55.0%, top = 17.5%)
    const widthRatio = slotCount === 4 ? 0.68 : 0.552
    const width = Math.round(bounds.width * widthRatio)
    const height = Math.max(260, Math.round(bounds.height * 0.175))
    const x = bounds.x + Math.round((bounds.width - width) / 2)
    const y = bounds.y + Math.round(bounds.height * 0.01)
    return { x, y, width, height }
  }

  public positionOverlayForMode(mode: 'augments' | 'shop' | 'champ_select', slotCount: 3 | 4 = 3): void {
    if (!this.overlayWindow || this.overlayWindow.isDestroyed()) return
    const layoutKey = `${mode}:${slotCount}`
    const next = this.computeOverlayBounds(mode, slotCount)
    const cur = this.overlayWindow.getBounds()
    if (
      this.lastOverlayLayoutKey === layoutKey &&
      cur.x === next.x &&
      cur.y === next.y &&
      cur.width === next.width &&
      cur.height === next.height
    ) {
      return
    }
    this.lastOverlayLayoutKey = layoutKey
    this.overlayWindow.setBounds(next)
  }

  public createOverlayWindow(): BrowserWindow {
    const initial = this.computeOverlayBounds('augments', 3)
    this.lastOverlayLayoutKey = 'augments:3'

    const overlay = new BrowserWindow({
      width: initial.width,
      height: initial.height,
      x: initial.x,
      y: initial.y,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      focusable: false, // WS_EX_NOACTIVATE: never steal keyboard focus from game
      show: false,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })

    // Enable WDA_EXCLUDEFROMCAPTURE (transparently omitted by WGC & stream software)
    overlay.setContentProtection(true)
    overlay.setAlwaysOnTop(true, 'screen-saver')
    overlay.setIgnoreMouseEvents(true, { forward: true })
    this.hardenNavigation(overlay)

    if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
      void overlay.loadURL(`${process.env['ELECTRON_RENDERER_URL']}/overlay.html`)
    } else {
      void overlay.loadFile(join(__dirname, '../renderer/overlay.html'))
    }

    overlay.on('closed', () => {
      this.overlayWindow = null
    })
    this.overlayWindow = overlay
    return overlay
  }

  public openCalibrationWindow(): BrowserWindow {
    if (this.calibrationWindow && !this.calibrationWindow.isDestroyed()) {
      if (this.calibrationWindow.isMinimized()) this.calibrationWindow.restore()
      this.calibrationWindow.show()
      this.calibrationWindow.focus()
      return this.calibrationWindow
    }

    const win = new BrowserWindow({
      width: 1180,
      height: 760,
      minWidth: 920,
      minHeight: 620,
      title: '冻结截图静态校准 · 按 Esc 退出并归还焦点',
      backgroundColor: '#141210',
      focusable: true,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })

    this.hardenNavigation(win)
    if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
      void win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}/calibrate.html`)
    } else {
      void win.loadFile(join(__dirname, '../renderer/calibrate.html'))
    }

    win.on('closed', () => {
      this.calibrationWindow = null
    })
    this.calibrationWindow = win
    return win
  }

  public setOverlayVisible(visible: boolean): void {
    this.overlayVisible = visible
    if (!this.overlayWindow) return
    if (visible) {
      this.overlayWindow.showInactive()
    } else {
      this.overlayWindow.hide()
    }
  }

  public toggleOverlay(): boolean {
    this.setOverlayVisible(!this.overlayVisible)
    return this.overlayVisible
  }

  public setOverlayInteractive(interactive: boolean): void {
    if (!this.overlayWindow) return
    if (this.hoverDebounceTimer) {
      clearTimeout(this.hoverDebounceTimer)
      this.hoverDebounceTimer = null
    }
    if (interactive) {
      this.overlayWindow.setIgnoreMouseEvents(false)
    } else {
      // 70 ms debounce prevents losing clicks when moving cursor across borders
      this.hoverDebounceTimer = setTimeout(() => {
        this.overlayWindow?.setIgnoreMouseEvents(true, { forward: true })
      }, 70)
    }
  }

  public registerHotkeys(callbacks: WindowCallbacks): void {
    this.hotkeyConflicts = []
    const bindings: Array<[string, () => void]> = [
      ['F7', () => this.toggleOverlay()],
      ['F8', () => callbacks.onManualRecognize()],
      ['CommandOrControl+Shift+F8', () => callbacks.onFreezeCalibrate()],
      ['F9', () => callbacks.onToggleMinimal()]
    ]

    for (const [accelerator, handler] of bindings) {
      try {
        const ok = globalShortcut.register(accelerator, handler)
        if (!ok) {
          this.hotkeyConflicts.push(`${accelerator} 已被其他程序占用`)
        }
      } catch {
        this.hotkeyConflicts.push(`${accelerator} 注册失败`)
      }
    }
  }

  public cleanup(): void {
    if (this.hoverDebounceTimer) {
      clearTimeout(this.hoverDebounceTimer)
    }
    if (this.tray && !this.tray.isDestroyed()) {
      this.tray.destroy()
    }
    this.tray = null
    globalShortcut.unregisterAll()
  }
}

export function acquireSingleInstanceLock(onSecondInstance: () => void): boolean {
  const gotLock = app.requestSingleInstanceLock()
  if (!gotLock) {
    app.quit()
    return false
  }
  app.on('second-instance', onSecondInstance)
  return true
}
