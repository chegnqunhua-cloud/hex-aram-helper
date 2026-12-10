import http from 'http'
import https from 'https'
import type { AiCoachConfig } from '../shared/types'

export interface AiCoachResponse {
  ok: boolean
  content?: string
  error?: string
}

export async function callOpenAiCompatibleReview(
  config: AiCoachConfig,
  prompt: string,
  timeoutMs = 35_000
): Promise<AiCoachResponse> {
  const baseUrl = config.apiBaseUrl.trim().replace(/\/+$/, '')
  const model = config.model.trim() || 'deepseek-chat'
  const apiKey = config.apiKey.trim()

  if (!baseUrl) {
    return { ok: false, error: '请先在 AI 教练设置中填写 API Base URL' }
  }
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(baseUrl)
  if (!apiKey && !isLocal) {
    return { ok: false, error: '未填写 API Key（或使用左侧「复制 Prompt」粘贴到你自己的 AI 网页免费分析）' }
  }

  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`
  let parsedUrl: URL
  try {
    parsedUrl = new URL(endpoint)
  } catch {
    return { ok: false, error: `API 地址格式无效：${endpoint}` }
  }

  const body = JSON.stringify({
    model,
    temperature: 0.4,
    messages: [
      {
        role: 'system',
        content: '你是专业且言简意赅的《英雄联盟》海克斯大乱斗教练，所有分析必须紧扣用户提供的真实数值与阵容，不编造不存在的数据。'
      },
      { role: 'user', content: prompt }
    ]
  })

  return new Promise((resolve) => {
    const transport = parsedUrl.protocol === 'http:' ? http : https
    const headers: Record<string, string | number> = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body)
    }
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`
    }

    const req = transport.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port ? Number(parsedUrl.port) : parsedUrl.protocol === 'http:' ? 80 : 443,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'POST',
        headers,
        timeout: timeoutMs
      },
      (res) => {
        const chunks: Buffer[] = []
        let totalBytes = 0
        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length
          if (totalBytes > 1024 * 1024) {
            req.destroy()
            resolve({ ok: false, error: 'AI 接口响应体超过 1 MB 上限' })
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8')
          const status = res.statusCode ?? 500
          if (status >= 400) {
            let errDetail = text.slice(0, 180)
            try {
              const j = JSON.parse(text) as { error?: { message?: string } }
              if (j?.error?.message) errDetail = j.error.message
            } catch {
              // keep raw snippet
            }
            resolve({ ok: false, error: `AI 接口返回 HTTP ${status}：${errDetail}` })
            return
          }
          try {
            const parsed = JSON.parse(text) as {
              choices?: Array<{ message?: { content?: string } }>
            }
            const content = parsed?.choices?.[0]?.message?.content?.trim()
            if (!content) {
              resolve({ ok: false, error: 'AI 接口返回成功，但内容为空' })
              return
            }
            resolve({ ok: true, content })
          } catch {
            resolve({ ok: false, error: 'AI 接口返回内容不是有效 JSON' })
          }
        })
      }
    )

    req.on('timeout', () => {
      req.destroy()
      resolve({ ok: false, error: 'AI 接口请求超时（35 秒），请稍后重试' })
    })
    req.on('error', (err) => {
      resolve({ ok: false, error: `请求失败：${err.message}` })
    })
    req.write(body)
    req.end()
  })
}
