import { ChildProcessWithoutNullStreams, spawn } from 'child_process'
import { existsSync } from 'fs'
import { join, resolve } from 'path'
import { createInterface } from 'readline'
import { app } from 'electron'
import type {
  CalibrationProfile,
  FailureCode,
  FreezeCapturePayload,
  OcrWorkerStatus
} from '../shared/types'
import { logError, logInfo, logWarn } from './logger'

export interface OcrSlotWire {
  slot_index: number
  raw_text: string
  ocr_conf: number
  augment_id: string | null
  matched_name: string | null
  match_mode: string
  match_score: number
  is_transmuted: boolean
  ambiguous_ids: string[] | null
}

export interface OcrFrameResponse {
  req_id: number
  kind: 'ok' | 'stage_skip' | 'fatal_error'
  code: FailureCode | null
  slot_count?: 3 | 4
  aspect_ratio?: string
  ui_scale?: number
  elapsed_ms?: number
  capture_ms?: number
  round?: number
  slot_rerolled?: boolean[]
  matched_count?: number
  message?: string
  capture_source?: string
  det_used?: boolean
  auto_calibrated?: boolean
  slots?: OcrSlotWire[]
}

interface PendingReq {
  resolve: (data: Record<string, unknown>) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

const MAX_RESTARTS_PER_MATCH = 3

export class OcrBridge {
  private proc: ChildProcessWithoutNullStreams | null = null
  private nextReqId = 1
  private pending = new Map<number, PendingReq>()
  private stopping = false
  private startPromise: Promise<boolean> | null = null
  private bundlePath = ''
  private aliasesPath = ''
  private status: OcrWorkerStatus = {
    ready: false,
    pythonPath: '',
    restarts: 0,
    lastCode: null,
    lastMessage: 'OCR 引擎未初始化',
    lastElapsedMs: null,
    augmentCount: 0,
    profileCount: 0
  }

  /**
   * 环境缺失（找不到 `ocr-worker/.venv` 或 `engine.py`）时为 true。
   * 这种情况与"worker 崩了但可自愈"必须分开：前者重试一万次也没用，
   * 后者才应该让上层继续调 `pollLive → ensureAlive → start`。
   * 以前两者共用 `ready=false`，上层被这个位锁死，重启链路形同虚设。
   */
  private envUnavailable = false

  private resolveWorkerPaths(): { pythonPath: string; enginePath: string } | null {
    const workerDirs = [
      resolve(app.getAppPath(), '../ocr-worker'),
      resolve(process.resourcesPath ?? '', 'ocr-worker'),
      resolve(process.cwd(), '../ocr-worker'),
      resolve(__dirname, '../../../ocr-worker')
    ]
    for (const wdir of workerDirs) {
      const enginePath = join(wdir, 'engine.py')
      if (!existsSync(enginePath)) continue
      const pyOverride = process.env.HEX_OCR_PYTHON
      const venvPy = join(wdir, '.venv/Scripts/python.exe')
      const pythonPath = pyOverride && existsSync(pyOverride) ? pyOverride : venvPy
      if (existsSync(pythonPath)) {
        return { pythonPath, enginePath }
      }
    }
    return null
  }

  public getStatus(): OcrWorkerStatus {
    return { ...this.status }
  }

  /**
   * 是否还值得再试一把：引擎没就绪、环境没缺、没在关机、重启次数没用完。
   *
   * 上层（自动识卡循环 / F8 手动识卡）不能用 `status.ready` 当唯一入口——
   * `ready` 在 worker 超时被杀后会一直保持 false，而唯一能把它重新置 true 的
   * 路径就是 `pollLive → ensureAlive → start`。用 `ready` 做门控会把这条路径也锁死，
   * 于是"一次超时 = 本场永久停扫"。
   */
  public canAutoRestart(): boolean {
    if (this.stopping || this.envUnavailable) return false
    if (!this.bundlePath || !this.aliasesPath) return false
    return this.status.restarts < MAX_RESTARTS_PER_MATCH
  }

  public async start(bundlePath: string, aliasesPath: string): Promise<boolean> {
    this.bundlePath = bundlePath
    this.aliasesPath = aliasesPath
    if (this.proc && this.status.ready) return true
    if (this.startPromise) return this.startPromise

    this.startPromise = this.doStart().finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  /**
   * 数据包热更新后切换 bundle/aliases 路径并平滑重启 OCR 识别进程。
   * 如果之前压根没配好 .venv 环境，只更新路径、不强行拉起。
   */
  public async restartWithPaths(bundlePath: string, aliasesPath: string): Promise<boolean> {
    this.bundlePath = bundlePath
    this.aliasesPath = aliasesPath
    if (this.envUnavailable) return false

    const oldProc = this.proc
    this.proc = null
    this.status.ready = false
    this.status.restarts = 0
    if (oldProc) {
      for (const [id, req] of this.pending.entries()) {
        clearTimeout(req.timer)
        req.reject(new Error('ocr-worker restarting with new bundle'))
        this.pending.delete(id)
      }
      try {
        if (oldProc.stdin.writable) {
          oldProc.stdin.write(JSON.stringify({ req_id: this.nextReqId++, cmd: 'shutdown' }) + '\n')
        }
      } catch {
        // ignore write failure
      }
      setTimeout(() => {
        if (oldProc.exitCode === null) oldProc.kill()
      }, 200)
    }
    logInfo('ocr', 'Reloading ocr-worker with updated bundle/aliases', { bundlePath, aliasesPath })
    return this.start(bundlePath, aliasesPath)
  }

  private async doStart(): Promise<boolean> {
    this.stopping = false
    const resolved = this.resolveWorkerPaths()
    if (!resolved) {
      this.envUnavailable = true
      this.status = {
        ...this.status,
        ready: false,
        pythonPath: '',
        lastCode: null,
        lastMessage: '未检测到 ocr-worker/.venv，图鉴与模拟浮窗可正常使用'
      }
      logWarn('ocr', 'Worker virtual environment not found; OCR disabled')
      return false
    }
    this.envUnavailable = false

    const userDataDir = app.getPath('userData')
    const calibrationPath = join(userDataDir, 'calibration.json')
    const userAliasesPath = join(userDataDir, 'user_aliases.json')

    logInfo('ocr', 'Spawning ocr-worker process', {
      pythonPath: resolved.pythonPath,
      enginePath: resolved.enginePath,
      calibrationPath
    })

    const child = spawn(
      resolved.pythonPath,
      [
        '-X',
        'utf8',
        resolved.enginePath,
        '--bundle',
        this.bundlePath,
        '--aliases',
        this.aliasesPath,
        '--calibration',
        calibrationPath,
        '--user-aliases',
        userAliasesPath
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    )

    this.proc = child
    this.status.pythonPath = resolved.pythonPath
    this.status.lastMessage = '正在连接 OCR 识别进程...'

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      try {
        const msg = JSON.parse(trimmed) as Record<string, unknown>
        const id = Number(msg.req_id)
        const pending = this.pending.get(id)
        if (pending) {
          clearTimeout(pending.timer)
          this.pending.delete(id)
          pending.resolve(msg)
        }
      } catch {
        // Ignore malformed output on stdout
      }
    })

    child.stderr.on('data', (chunk: Buffer) => {
      const errLine = chunk.toString('utf-8').trim()
      if (errLine) {
        console.error('[ocr-worker]', errLine)
        logWarn('ocr-stderr', errLine)
      }
    })

    child.on('exit', (code) => {
      // 旧进程延迟退出时必须忽略：否则它会把刚拉起的新 proc 和 ready 一起清空，
      // 让"重启成功"在几百毫秒后又被自己判成"挂了"。
      if (this.proc !== child && !this.stopping) {
        logWarn('ocr', 'Stale worker exit ignored', { code: code ?? 'signal' })
        return
      }
      this.proc = null
      this.status.ready = false
      for (const [id, req] of this.pending.entries()) {
        clearTimeout(req.timer)
        req.reject(new Error(`ocr-worker exited (${code ?? 'signal'})`))
        this.pending.delete(id)
      }
      if (!this.stopping) {
        this.status.lastCode = 'SIDECAR_TIMEOUT_OR_CRASH'
        this.status.lastMessage = `OCR 进程异常退出 (${code ?? 'signal'})`
        logError('ocr', 'Worker process exited unexpectedly', { code: code ?? 'signal' })
      } else {
        logInfo('ocr', 'Worker process exited during shutdown', { code: code ?? 'signal' })
      }
    })

    try {
      const ping = await this.sendRequest({ cmd: 'ping' }, 15000)
      if (ping.kind === 'ok' && ping.ready) {
        this.status.augmentCount = Number(ping.augment_count ?? 0)
        this.status.profileCount = Number(ping.profile_count ?? 0)
        this.status.lastMessage = '正在预热 PP-OCRv5 模型...'
        logInfo('ocr', 'Worker ping ok, starting model warmup', {
          augmentCount: this.status.augmentCount,
          profileCount: this.status.profileCount
        })
        const warmStart = Date.now()
        try {
          const warmed = await this.sendRequest({ cmd: 'warmup' }, 25000)
          this.status.ready = Boolean(warmed.kind === 'ok')
          this.status.lastCode = null
          this.status.lastMessage = 'OCR 引擎就绪（WGC + PP-OCRv5 rec，已预热）'
          logInfo('ocr', 'Worker warmup complete', {
            ready: this.status.ready,
            elapsedMs: Date.now() - warmStart
          })
          return this.status.ready
        } catch (warmErr) {
          this.status.ready = false
          this.status.lastCode = 'SIDECAR_TIMEOUT_OR_CRASH'
          this.status.lastMessage = `OCR 预热超时: ${warmErr instanceof Error ? warmErr.message : String(warmErr)}`
          logError('ocr', 'Worker warmup failed', {
            error: warmErr instanceof Error ? warmErr.message : String(warmErr),
            elapsedMs: Date.now() - warmStart
          })
          return false
        }
      }
      logWarn('ocr', 'Worker ping returned not ready', { kind: ping.kind, ready: ping.ready })
      return false
    } catch (err) {
      this.status.ready = false
      this.status.lastCode = 'SIDECAR_TIMEOUT_OR_CRASH'
      this.status.lastMessage = `OCR 初始化超时: ${err instanceof Error ? err.message : String(err)}`
      logError('ocr', 'Worker initialization failed', {
        error: err instanceof Error ? err.message : String(err)
      })
      return false
    }
  }

  private async ensureAlive(): Promise<boolean> {
    if (this.proc && this.status.ready) return true
    if (this.stopping || !this.bundlePath || !this.aliasesPath) return false
    if (this.envUnavailable) {
      // 环境缺失（无 .venv）：重试也不会成功，且不该消耗本局的重启额度。
      return false
    }
    if (this.status.restarts >= MAX_RESTARTS_PER_MATCH) {
      this.status.lastCode = 'SIDECAR_TIMEOUT_OR_CRASH'
      this.status.lastMessage = `OCR 本局自动重启已达上限 (${MAX_RESTARTS_PER_MATCH} 次)，下一场对局会自动恢复`
      logError('ocr', 'Worker restart cap reached', { restarts: this.status.restarts })
      return false
    }
    this.status.restarts += 1
    logWarn('ocr', 'Restarting ocr-worker', { attempt: this.status.restarts, max: MAX_RESTARTS_PER_MATCH })
    return this.start(this.bundlePath, this.aliasesPath)
  }

  private sendRequest(payload: Record<string, unknown>, timeoutMs = 4500): Promise<Record<string, unknown>> {
    return new Promise((resolvePromise, rejectPromise) => {
      if (!this.proc || !this.proc.stdin.writable) {
        rejectPromise(new Error('ocr-worker not running'))
        return
      }
      const reqId = this.nextReqId++
      const timer = setTimeout(() => {
        this.pending.delete(reqId)
        this.status.lastCode = 'SIDECAR_TIMEOUT_OR_CRASH'
        this.status.lastMessage = 'OCR 请求超时'
        logError('ocr', 'Worker request timed out; killing process', {
          cmd: payload.cmd,
          reqId,
          timeoutMs
        })
        // Terminate wedged worker so next call can cleanly auto-restart.
        // 必须同步把 ready 置 false：Windows 上 child 的 'exit' 是异步派发的，
        // 在它到达前的窗口里若立刻按 F8，ensureAlive() 会看到 proc && ready 都为真，
        // 直接往正在死的 stdin 写入 → EPIPE / 写已销毁流的异常。
        this.status.ready = false
        this.proc?.kill()
        rejectPromise(new Error('SIDECAR_TIMEOUT_OR_CRASH'))
      }, timeoutMs)

      this.pending.set(reqId, { resolve: resolvePromise, reject: rejectPromise, timer })
      this.proc.stdin.write(JSON.stringify({ req_id: reqId, ...payload }) + '\n', 'utf-8')
    })
  }

  private async callWithRecovery(payload: Record<string, unknown>, timeoutMs = 5000): Promise<OcrFrameResponse> {
    const alive = await this.ensureAlive()
    if (!alive) {
      return {
        req_id: 0,
        kind: 'fatal_error',
        code: this.status.lastCode ?? 'SIDECAR_TIMEOUT_OR_CRASH',
        message: this.status.lastMessage
      }
    }
    const raw = (await this.sendRequest(payload, timeoutMs)) as unknown as OcrFrameResponse
    if (typeof raw.elapsed_ms === 'number') {
      this.status.lastElapsedMs = raw.elapsed_ms
    }
    if (raw.code) {
      this.status.lastCode = raw.code
    } else if (raw.kind === 'ok') {
      this.status.lastCode = null
    }
    return raw
  }

  public async pollLive(opts: {
    force?: boolean
    ui_scale?: number
    slot_count_hint?: 3 | 4 | null
    game_level?: number | null
  }): Promise<OcrFrameResponse> {
    return this.callWithRecovery({ cmd: 'poll_live', ...opts }, 8000)
  }

  public async recognizeImage(
    imagePath: string,
    opts: { force?: boolean; ui_scale?: number; slot_count_hint?: 3 | 4 | null } = {}
  ): Promise<OcrFrameResponse> {
    return this.callWithRecovery({ cmd: 'recognize_image', image_path: imagePath, force: true, ...opts }, 15000)
  }

  public async freezeCapture(): Promise<FreezeCapturePayload | { kind: string; code?: FailureCode; message?: string }> {
    const alive = await this.ensureAlive()
    if (!alive) {
      return { kind: 'fatal_error', code: 'SIDECAR_TIMEOUT_OR_CRASH', message: this.status.lastMessage }
    }
    const res = await this.sendRequest({ cmd: 'freeze_capture', allow_desktop_fallback: true }, 6000)
    if (res.kind !== 'ok') {
      logWarn('ocr', 'freeze_capture failed', {
        kind: res.kind,
        code: res.code ?? 'CAPTURE_DRIVER_FALLBACK',
        message: res.message
      })
      return {
        kind: String(res.kind),
        code: (res.code as FailureCode | undefined) ?? 'CAPTURE_DRIVER_FALLBACK',
        message: String(res.message ?? '冻结截图失败')
      }
    }
    logInfo('ocr', 'freeze_capture ok', {
      source: res.source,
      size: `${res.width}x${res.height}`,
      aspect: res.aspect_ratio,
      code: res.code ?? null
    })
    return {
      source: String(res.source ?? 'desktop_fallback'),
      code: (res.code as FailureCode | null) ?? null,
      message: String(res.message ?? ''),
      width: Number(res.width ?? 1920),
      height: Number(res.height ?? 1080),
      aspect_ratio: String(res.aspect_ratio ?? '16:9'),
      image_data_url: String(res.image_data_url ?? ''),
      profiles: (res.profiles as CalibrationProfile[]) ?? []
    }
  }

  public async getProfiles(): Promise<CalibrationProfile[]> {
    if (!(await this.ensureAlive())) return []
    const res = await this.sendRequest({ cmd: 'get_profiles' }, 3000)
    return (res.profiles as CalibrationProfile[]) ?? []
  }

  public async saveProfile(
    profile: CalibrationProfile,
    sampleImageB64?: string
  ): Promise<{ ok: boolean; profiles?: CalibrationProfile[]; message?: string }> {
    if (!(await this.ensureAlive())) {
      return { ok: false, message: this.status.lastMessage }
    }
    const res = await this.sendRequest(
      { cmd: 'save_profile', profile, sample_image_b64: sampleImageB64 ?? null },
      4000
    )
    if (res.kind === 'ok') {
      const profiles = (res.profiles as CalibrationProfile[]) ?? []
      this.status.profileCount = profiles.length
      logInfo('ocr', 'Calibration profile saved', {
        aspect: profile.aspect_ratio,
        uiScale: profile.ui_scale,
        slotCount: profile.slot_count,
        totalProfiles: profiles.length
      })
      return { ok: true, profiles }
    }
    logWarn('ocr', 'Failed to save calibration profile', { message: res.message })
    return { ok: false, message: String(res.message ?? '保存失败') }
  }

  public async saveUserAlias(rawText: string, augmentId: string): Promise<boolean> {
    if (!(await this.ensureAlive())) return false
    const res = await this.sendRequest({ cmd: 'save_user_alias', raw_text: rawText, augment_id: augmentId }, 3000)
    return res.kind === 'ok'
  }

  public async resetMatch(): Promise<void> {
    this.status.restarts = 0
    if (this.proc && this.status.ready) {
      try {
        await this.sendRequest({ cmd: 'reset_match' }, 2000)
      } catch {
        // ignore during reset
      }
    }
  }

  public dispose(): void {
    this.stopping = true
    if (this.proc) {
      try {
        if (this.proc.stdin.writable) {
          this.proc.stdin.write(JSON.stringify({ req_id: this.nextReqId++, cmd: 'shutdown' }) + '\n')
        }
      } catch {
        // ignore write failure
      }
      const p = this.proc
      setTimeout(() => {
        if (p.exitCode === null) p.kill()
      }, 300)
      this.proc = null
    }
    this.status.ready = false
  }
}
