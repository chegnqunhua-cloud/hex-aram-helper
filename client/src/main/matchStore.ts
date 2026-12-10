import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import { summarizeMatchHistory } from '../shared/matchReview'
import { mergeCloudIntoLocal } from '../shared/matchMerge'
import type { MatchRecord } from '../shared/types'

export const MAX_RETAINED_MATCHES = 2000

export class MatchStore {
  private readonly dirPath: string
  private readonly jsonlPath: string
  private readonly aggregatesPath: string

  public constructor(baseDir?: string) {
    this.dirPath = baseDir ?? join(app.getPath('userData'), 'history')
    this.jsonlPath = join(this.dirPath, 'matches.jsonl')
    this.aggregatesPath = join(this.dirPath, 'aggregates.json')
  }

  public loadRecords(): MatchRecord[] {
    if (!existsSync(this.jsonlPath)) return []
    const raw = readFileSync(this.jsonlPath, 'utf-8')
    const out: MatchRecord[] = []
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed) as MatchRecord
        if (parsed && parsed.id && parsed.heroId) {
          out.push(parsed)
        }
      } catch {
        // skip corrupt line safely
      }
    }
    return out.sort((a, b) => b.endedAt - a.endedAt)
  }

  private writeAllRecords(recordsDesc: MatchRecord[]): MatchRecord[] {
    mkdirSync(this.dirPath, { recursive: true })
    const kept = recordsDesc.slice(0, MAX_RETAINED_MATCHES)
    const chronological = [...kept].reverse()
    const body = chronological.map((r) => JSON.stringify(r)).join('\n') + (chronological.length > 0 ? '\n' : '')
    const tmpJsonl = `${this.jsonlPath}.tmp`
    writeFileSync(tmpJsonl, body, 'utf-8')
    renameSync(tmpJsonl, this.jsonlPath)

    const summary = summarizeMatchHistory(kept)
    const tmpAgg = `${this.aggregatesPath}.tmp`
    writeFileSync(tmpAgg, JSON.stringify({ updatedAt: Date.now(), summary }, null, 2), 'utf-8')
    renameSync(tmpAgg, this.aggregatesPath)
    return kept
  }

  public appendMatch(record: MatchRecord): MatchRecord[] {
    const existing = this.loadRecords().filter((r) => r.id !== record.id)
    if (existing.length < MAX_RETAINED_MATCHES) {
      mkdirSync(this.dirPath, { recursive: true })
      appendFileSync(this.jsonlPath, `${JSON.stringify(record)}\n`, 'utf-8')
      const all = [record, ...existing]
      const summary = summarizeMatchHistory(all)
      const tmpAgg = `${this.aggregatesPath}.tmp`
      writeFileSync(tmpAgg, JSON.stringify({ updatedAt: Date.now(), summary }, null, 2), 'utf-8')
      renameSync(tmpAgg, this.aggregatesPath)
      return all
    }
    return this.writeAllRecords([record, ...existing])
  }

  public updateResult(matchId: string, result: MatchRecord['result']): MatchRecord[] {
    const updated = this.loadRecords().map((r) => (r.id === matchId ? { ...r, result } : r))
    return this.writeAllRecords(updated)
  }

  public saveAiReview(matchId: string, aiReview: string): MatchRecord[] {
    const updated = this.loadRecords().map((r) => (r.id === matchId ? { ...r, aiReview } : r))
    return this.writeAllRecords(updated)
  }

  public deleteMatch(matchId: string): MatchRecord[] {
    const filtered = this.loadRecords().filter((r) => r.id !== matchId)
    return this.writeAllRecords(filtered)
  }

  public upsertMergedCloudMatches(cloudRecords: MatchRecord[]): {
    records: MatchRecord[]
    importedCount: number
    mergedCount: number
  } {
    const existing = this.loadRecords()
    let importedCount = 0
    let mergedCount = 0

    for (const c of cloudRecords) {
      if (!c.gameId) continue

      // 已有同 gameId（live 局结算时写入了 gameId）：不跳过，而是补全。
      // 否则 live 局的 selectedAugments / 伤害分项永远补不上——这正是命中率一直为 0 的原因。
      const sameGameIdx = existing.findIndex((r) => r.gameId === c.gameId)
      if (sameGameIdx >= 0) {
        const { record, changed } = mergeCloudIntoLocal(existing[sameGameIdx], c)
        if (changed) {
          existing[sameGameIdx] = record
          mergedCount += 1
        }
        continue
      }

      const matchIdx = existing.findIndex(
        (r) =>
          !r.gameId &&
          !r.isSample &&
          r.heroId === c.heroId &&
          Math.abs(r.endedAt - c.endedAt) <= 180_000
      )
      if (matchIdx >= 0) {
        existing[matchIdx] = mergeCloudIntoLocal(existing[matchIdx], c).record
        mergedCount += 1
      } else {
        existing.push(c)
        importedCount += 1
      }
    }

    if (importedCount === 0 && mergedCount === 0) {
      return { records: existing, importedCount: 0, mergedCount: 0 }
    }
    const sorted = existing.sort((a, b) => b.endedAt - a.endedAt)
    const persisted = this.writeAllRecords(sorted)
    return { records: persisted, importedCount, mergedCount }
  }
}
