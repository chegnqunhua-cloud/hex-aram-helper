import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'fs'
import { join } from 'path'

export type LogLevel = 'INFO' | 'WARN' | 'ERROR'

const MAX_LOG_BYTES = 2 * 1024 * 1024 // 2 MB auto-rotate

let logFilePath: string | null = null

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function pad3(n: number): string {
  return String(n).padStart(3, '0')
}

function formatLocalTimestamp(d = new Date()): string {
  return (
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`
  )
}

function rotateIfNeeded(target: string): void {
  try {
    if (!existsSync(target)) return
    if (statSync(target).size < MAX_LOG_BYTES) return
    const prev = target.replace(/\.log$/i, '.prev.log')
    if (existsSync(prev)) {
      unlinkSync(prev)
    }
    renameSync(target, prev)
  } catch {
    // Non-fatal: never block app execution due to log rotation
  }
}

export function initLogger(logDir: string): string {
  try {
    mkdirSync(logDir, { recursive: true })
    const target = join(logDir, 'runtime.log')
    rotateIfNeeded(target)
    logFilePath = target
    appendFileSync(
      target,
      `\n========== SESSION START ${formatLocalTimestamp()} ==========\n`,
      'utf-8'
    )
    return target
  } catch {
    logFilePath = null
    return ''
  }
}

export function getLogFilePath(): string | null {
  return logFilePath
}

function sanitizeValue(val: unknown): string {
  if (val === undefined || val === null) return ''
  if (typeof val === 'string') return val.replace(/\r?\n/g, ' | ')
  try {
    return JSON.stringify(val)
  } catch {
    return String(val)
  }
}

export function writeLog(level: LogLevel, scope: string, message: string, meta?: Record<string, unknown>): void {
  if (!logFilePath) return
  try {
    rotateIfNeeded(logFilePath)
    const cleanMsg = message.replace(/\r?\n/g, ' | ')
    let suffix = ''
    if (meta && Object.keys(meta).length > 0) {
      const pairs = Object.entries(meta)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}=${sanitizeValue(v)}`)
      if (pairs.length > 0) {
        suffix = ' ' + pairs.join(' ')
      }
    }
    const line = `[${formatLocalTimestamp()}] [${level}] [${scope}] ${cleanMsg}${suffix}\n`
    appendFileSync(logFilePath, line, 'utf-8')
  } catch {
    // Non-fatal
  }
}

export function logInfo(scope: string, message: string, meta?: Record<string, unknown>): void {
  writeLog('INFO', scope, message, meta)
}

export function logWarn(scope: string, message: string, meta?: Record<string, unknown>): void {
  writeLog('WARN', scope, message, meta)
}

export function logError(scope: string, message: string, meta?: Record<string, unknown>): void {
  writeLog('ERROR', scope, message, meta)
}
