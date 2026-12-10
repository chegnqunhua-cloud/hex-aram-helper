import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkAndApplyUpdates } from '../src/main/dataUpdater.ts'
import {
  comparePatch,
  compareSemver,
  describeDataAge,
  evaluateUpdatePlan,
  isAllowedDownloadUrl,
  isAllowedUpdateUrl,
  isSafeManifestFilename,
  pickDataCutoff
} from '../src/shared/updateLogic.ts'
import {
  classifyLiveClientError,
  parseChampSelectSession,
  parseLcuCommandLine,
  parseLiveClientPayload,
  parseLockfileContent
} from '../src/main/localClient.ts'
import {
  championIconUrl,
  championSplashUrl,
  itemIconUrl,
  resolveAssetTarget,
  spellIconUrl
} from '../src/shared/assetUrls.ts'
import {
  buildShopAdvice,
  computeItemPurchasePlan,
  getAdvisorMetrics,
  inferHeroArchetype,
  pickCoreBuild,
  pickFallbackTargets,
  resetRecommendationFatigue,
  shouldAutoShowShopStrip
} from '../src/shared/buildAdvisor.ts'
import { deriveArchetypeOptions } from '../src/shared/buildArchetypes.ts'
import { buildChampSelectAdvice, formatBalanceBadges } from '../src/shared/champSelectAdvisor.ts'
import { deriveLocalDamageProfiles, heroMagicShare, readEnemyDamage, tierResistTag } from '../src/shared/damageProfile.ts'
import { extractDetectedAugmentIds } from '../src/main/localClient.ts'
import { mergeCloudIntoLocal } from '../src/shared/matchMerge.ts'
import { decideLiveTransition, LIVE_LOST_END_TICKS } from '../src/shared/liveState.ts'
import { computeRecommendationStats } from '../src/shared/matchReview.ts'
import {
  buildMatchRecordFromCloudDetail,
  parseLcuGameDetail,
  parseLcuMatchList,
  parseRankedStats
} from '../src/shared/lcuHistoryParser.ts'
import {
  buildHistoryReviewPrompt,
  buildSingleMatchPrompt,
  computeMatchPerformanceScore,
  diagnoseMatchCounters,
  enrichMatchRecordMetrics,
  summarizeMatchHistory
} from '../src/shared/matchReview.ts'
import {
  evaluateAugmentSlots,
  getAugmentCatalogIndex,
  hexScoreFromRank,
  hexTierOf,
  getHeroCatalogSummary,
  pickDistinctSimIds,
  resolveHeroIdFromLive,
  wilsonLowerBound,
  wilsonLowerBoundFromRate
} from '../src/shared/scoring.ts'
import type { BundleData, ManifestData, MatchPlayerDigest, MatchRecord } from '../src/shared/types.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SNAPSHOTS_DIR = resolve(__dirname, '../snapshots')

function loadRealBundle(): { manifest: ManifestData; bundle: BundleData } {
  const manifest = JSON.parse(readFileSync(resolve(SNAPSHOTS_DIR, 'manifest.json'), 'utf-8')) as ManifestData
  const pInfo = manifest.patches[manifest.default_patch]
  const buf = readFileSync(resolve(SNAPSHOTS_DIR, pInfo.bundle))
  assert.equal(createHash('sha256').update(buf).digest('hex'), pInfo.sha256)
  assert.ok(buf.length < 1_048_576, `Bundle must stay < 1 MB, got ${buf.length}`)
  const bundle = JSON.parse(buf.toString('utf-8')) as BundleData
  // 与 bundleLoader 一致：规则表带 sha 校验与 Patch 一致性检查，通过后才挂到 bundle 上
  const rulesMeta = manifest.item_rules
  if (rulesMeta) {
    const rulesBuf = readFileSync(resolve(SNAPSHOTS_DIR, rulesMeta.file))
    assert.equal(createHash('sha256').update(rulesBuf).digest('hex'), rulesMeta.sha256, 'item_rules sha mismatch')
    const rules = JSON.parse(rulesBuf.toString('utf-8')) as BundleData['item_rules']
    assert.equal(rules?.patch, manifest.default_patch, 'item_rules patch must match default patch')
    bundle.item_rules = rules
  }
  return { manifest, bundle }
}

test('real snapshot bundle verifies and supports 3-card and 4-card (Jhin) evaluation', () => {
  const { bundle } = loadRealBundle()
  const yasuoId = '157'
  const detail = getHeroCatalogSummary(bundle, yasuoId)
  assert.ok(detail !== null, 'Yasuo (157) should exist in bundle')
  assert.ok(detail.topAugments.length >= 4, 'Yasuo should have >= 4 eligible augments')

  // 3-card evaluation
  const picks3 = detail.topAugments.slice(0, 3).map((a) => a.id)
  const eval3 = evaluateAugmentSlots(bundle, yasuoId, picks3, [false, false, false])
  assert.equal(eval3.length, 3)
  assert.equal(eval3.filter((s) => s.isBest).length, 1)
  assert.equal(eval3.filter((s) => s.rerollAdvice === '先刷博上限').length, 2)

  // 4-card (Jhin map) evaluation
  const picks4 = detail.topAugments.slice(0, 4).map((a) => a.id)
  const eval4 = evaluateAugmentSlots(bundle, yasuoId, picks4, [false, false, false, false])
  assert.equal(eval4.length, 4)
  assert.equal(eval4.filter((s) => s.isBest).length, 1)
  assert.equal(eval4.filter((s) => s.rerollAdvice === '先刷博上限').length, 3)

  // P1-2: Unrecognized empty slot must NEVER be advised '先刷博上限'
  const partialEval = evaluateAugmentSlots(bundle, yasuoId, [picks3[0], '', picks3[1]], [false, false, false])
  assert.equal(partialEval[1].rerollAdvice, '未识别')
  assert.equal(partialEval[1].verdict, '数据不足')
  assert.equal(partialEval[1].isBest, false)
})

test('P0-1: resolveHeroIdFromLive resolves English internal names and never falls back to Yasuo', () => {
  const { bundle } = loadRealBundle()
  assert.equal(resolveHeroIdFromLive(bundle, 'game_character_displayname_Ahri', '九尾妖狐'), '103')
  assert.equal(resolveHeroIdFromLive(bundle, 'game_character_displayname_MonkeyKing', ''), '62')
  assert.equal(resolveHeroIdFromLive(bundle, '', 'Ahri'), '103')
  assert.equal(resolveHeroIdFromLive(bundle, '', '阿狸'), '103')
  assert.equal(resolveHeroIdFromLive(bundle, 'game_character_displayname_NonExistentHero', '不存在'), null)
})

test('wilsonLowerBound penalizes tiny samples and sorts monotonically by fused rate', () => {
  assert.ok(wilsonLowerBound(18, 30) < wilsonLowerBound(11000, 20000))
  assert.ok(wilsonLowerBoundFromRate(0.56, 1000) > wilsonLowerBoundFromRate(0.52, 1000))
})

test('pickDistinctSimIds never duplicates IDs when pool.length === 4', () => {
  const pool4 = [{ aid: '101' }, { aid: '102' }, { aid: '103' }, { aid: '104' }]
  const picked = pickDistinctSimIds(pool4, 4)
  assert.equal(picked.length, 4)
  assert.equal(new Set(picked).size, 4)
})

test('localClient matches player by riotId when summonerName is empty and never falls back to players[0]', () => {
  const matched = parseLiveClientPayload({
    gameData: { gameMode: 'KIWI' },
    activePlayer: {
      riotId: '测试玩家#1234',
      summonerName: '',
      currentGold: 2450
    },
    allPlayers: [
      {
        riotId: '敌方一号#0001',
        summonerName: 'EnemyOne',
        championName: 'Lux',
        rawChampionName: 'game_character_displayname_Lux',
        isDead: true,
        respawnTimer: 18,
        summonerSpells: {
          summonerSpellOne: { rawDisplayName: 'GeneratedTip_Spell_Flash_DisplayName' }
        }
      },
      {
        riotId: '测试玩家#1234',
        summonerName: '',
        championName: '九尾妖狐',
        rawChampionName: 'game_character_displayname_Ahri',
        isDead: false,
        respawnTimer: 0,
        summonerSpells: {
          summonerSpellOne: { rawDisplayName: 'Augment_ARAM_Flashy_Name' }
        }
      }
    ]
  })
  assert.equal(matched.state, 'in_kiwi')
  assert.equal(matched.playerMatched, true)
  assert.equal(matched.activeHeroName, '九尾妖狐')
  assert.equal(matched.activeRawHeroName, 'Ahri')
  assert.equal(matched.isDead, false)
  assert.deepEqual(matched.detectedAugmentKeys, ['Augment_ARAM_Flashy_Name'])
  assert.equal(matched.lastError, null)

  // Unmatched activePlayer must NEVER fall back to players[0] (EnemyOne)
  const unmatched = parseLiveClientPayload({
    gameData: { gameMode: 'KIWI' },
    activePlayer: {
      riotId: '不存在#9999',
      summonerName: '',
      currentGold: 1200
    },
    allPlayers: [
      {
        riotId: '敌方一号#0001',
        championName: 'Lux',
        rawChampionName: 'game_character_displayname_Lux',
        isDead: true,
        respawnTimer: 22,
        summonerSpells: {
          summonerSpellOne: { rawDisplayName: 'Augment_ARAM_EnemyOnly' }
        }
      }
    ]
  })
  assert.equal(unmatched.state, 'player_unknown')
  assert.equal(unmatched.playerMatched, false)
  assert.equal(unmatched.activeHeroName, '')
  assert.equal(unmatched.activeRawHeroName, '')
  assert.equal(unmatched.isDead, false)
  assert.equal(unmatched.respawnTimer, 0)
  assert.deepEqual(unmatched.detectedAugmentKeys, [])
})

test('localClient distinguishes non-KIWI mode and classifies TLS vs unreachable errors', () => {
  const aram = parseLiveClientPayload({
    gameData: { gameMode: 'ARAM' },
    activePlayer: { riotId: 'P1#1', currentGold: 500 },
    allPlayers: [{ riotId: 'P1#1', championName: 'Ashe', rawChampionName: 'game_character_displayname_Ashe' }]
  })
  assert.equal(aram.connected, true)
  assert.equal(aram.state, 'not_kiwi')
  assert.equal(aram.isKiwi, false)
  assert.equal(aram.activeRawHeroName, 'Ashe')
  assert.equal(aram.lastError, null)

  const certErr = classifyLiveClientError(new Error('UNABLE_TO_VERIFY_LEAF_SIGNATURE'))
  assert.equal(certErr.state, 'error')
  assert.equal(certErr.lastError, 'TLS_CERT_ERROR')

  const missingPemErr = classifyLiveClientError(new Error('TLS_CERT_MISSING_RIOT_PEM'))
  assert.equal(missingPemErr.state, 'error')
  assert.equal(missingPemErr.lastError, 'TLS_CERT_ERROR')

  const offlineErr = classifyLiveClientError(new Error('connect ECONNREFUSED 127.0.0.1:2999'))
  assert.equal(offlineErr.state, 'disconnected')
  assert.equal(offlineErr.lastError, 'LIVE_API_UNREACHABLE')
})

test('localClient lockfile and command-line parsers extract port and token', () => {
  assert.deepEqual(parseLockfileContent('LeagueClient:1234:54321:abc-TOKEN_1:https\n'), {
    port: 54321,
    token: 'abc-TOKEN_1'
  })
  assert.equal(parseLockfileContent('broken'), null)

  assert.deepEqual(
    parseLcuCommandLine('"C:\\League\\LeagueClientUx.exe" --app-port=61234 --remoting-auth-token=xyz_99-A'),
    { port: 61234, token: 'xyz_99-A' }
  )
  assert.equal(parseLcuCommandLine('LeagueClientUx.exe --no-flags'), null)
})

test('buildAdvisor computes recursive buy-diff, subtracts owned components, and triggers attribute-tag counters', () => {
  const { bundle } = loadRealBundle()
  // Test recursive buy-diff on Morellonomicon (3165 = 2850G = Oblivion Orb 3916 + Blasting Wand 1026 + Kindlegem 3067)
  const planOwnedOrb = computeItemPurchasePlan(bundle, '3165', ['3916'], 1500, 'core')
  assert.ok(planOwnedOrb !== null)
  assert.equal(planOwnedOrb.totalCost, bundle.items['3165'].g)
  assert.equal(planOwnedOrb.remainingCost, bundle.items['3165'].g - bundle.items['3916'].g)
  assert.equal(planOwnedOrb.canBuyNow, false)
  assert.ok(planOwnedOrb.ownedComponents.includes(bundle.items['3916'].n))
  assert.ok(planOwnedOrb.affordableComponents.length > 0, 'Should suggest affordable missing components')

  const planCanFinish = computeItemPurchasePlan(bundle, '3165', ['3916', '1026'], 2000, 'core')
  assert.ok(planCanFinish !== null)
  assert.equal(planCanFinish.canBuyNow, true)
  assert.equal(planCanFinish.goldShort, 0)

  // Test full death shop advice for Teemo (17) vs heavy AP + heavy healing enemies
  const advice = buildShopAdvice(bundle, '17', {
    currentGold: 2450,
    isDead: true,
    respawnTimer: 16,
    gameTime: 620,
    ownedItemIds: ['1026'],
    enemies: [
      { rawChampionName: 'Ahri', championName: '阿狸', level: 10, itemIds: ['3153'] },
      { rawChampionName: 'Lux', championName: '拉克丝', level: 10, itemIds: ['3072'] },
      { rawChampionName: 'Syndra', championName: '辛德拉', level: 10, itemIds: [] },
      { rawChampionName: 'Soraka', championName: '索拉卡', level: 9, itemIds: [] },
      { rawChampionName: 'Malphite', championName: '墨菲特', level: 10, itemIds: ['3075'] }
    ],
    trigger: 'dead'
  })
  assert.ok(advice !== null)
  assert.ok(advice.coreTargets.length >= 2)
  assert.ok(advice.counterAlerts.some((a) => a.kind === 'healing' && Boolean(a.quickComponent)))
  assert.ok(advice.counterAlerts.some((a) => a.kind === 'heavy_ap'))

  // Auto-show trigger: opening fountain (gameTime<=65, gold>=950, 0 items) and dead both trigger; normal alive does not
  const liveOpening = parseLiveClientPayload({
    gameData: { gameMode: 'KIWI', gameTime: 18 },
    activePlayer: { riotId: 'P#1', currentGold: 1400 },
    allPlayers: [{ riotId: 'P#1', team: 'ORDER', championName: '提莫', rawChampionName: 'game_character_displayname_Teemo', isDead: false, items: [] }]
  })
  assert.equal(shouldAutoShowShopStrip(liveOpening), 'opening')

  const liveMidAlive = parseLiveClientPayload({
    gameData: { gameMode: 'KIWI', gameTime: 300 },
    activePlayer: { riotId: 'P#1', currentGold: 2200 },
    allPlayers: [{ riotId: 'P#1', team: 'ORDER', championName: '提莫', rawChampionName: 'game_character_displayname_Teemo', isDead: false, items: [{ itemID: 6653, slot: 0 }] }]
  })
  assert.equal(shouldAutoShowShopStrip(liveMidAlive), null)
})

test('recommendations gate hybrid-defense items for squishies, keep them for tanks, and rotate repeats', () => {
  const { bundle } = loadRealBundle()
  resetRecommendationFatigue()

  const enemyAp = [
    { rawChampionName: 'Ahri', championName: '阿狸', level: 10, itemIds: ['3153'] },
    { rawChampionName: 'Lux', championName: '拉克丝', level: 10, itemIds: ['3072'] },
    { rawChampionName: 'Syndra', championName: '辛德拉', level: 10, itemIds: [] }
  ]

  // 射手/法师（烬）缺魔抗时，不应再推「护甲+魔抗+生命」的纯防御混装
  const squishy = buildShopAdvice(bundle, '202', {
    currentGold: 3000,
    isDead: true,
    respawnTimer: 15,
    gameTime: 700,
    ownedItemIds: [],
    enemies: enemyAp,
    trigger: 'dead'
  })
  assert.ok(squishy !== null)
  const mrAlert = squishy.counterAlerts.find((a) => a.kind === 'heavy_ap')
  assert.ok(mrAlert, 'heavy AP counter alert should trigger')
  const pickedTags = bundle.items[mrAlert.primaryItem.id].t ?? []
  assert.notEqual(mrAlert.primaryItem.id, '2524', 'hybrid defense item must not be recommended to squishies')
  assert.ok(
    !(pickedTags.includes('arm') && pickedTags.includes('mr') && pickedTags.includes('hp')),
    `unexpected hybrid defense pick: ${mrAlert.primaryItem.name}`
  )

  // 坦克（诺提勒斯）核心装出完后，仍然推荐高胜率坦装，并带本人样本角标
  const tankOwned = ['3084', '2502', '3083']
  const tankAdvice = buildShopAdvice(bundle, '111', {
    currentGold: 3200,
    isDead: true,
    respawnTimer: 14,
    gameTime: 900,
    ownedItemIds: tankOwned,
    enemies: [],
    trigger: 'dead'
  })
  assert.ok(tankAdvice !== null)
  const tube = tankAdvice.coreTargets.find((p) => p.id === '2524')
  assert.ok(tube, 'tank should still get the high-winrate hybrid defense item')
  assert.ok((tube!.sampleGames ?? 0) >= 300, 'sample games should be exported for the badge')
  assert.ok((tube!.sampleWinRate ?? 0) > 0.5, 'sample winrate should be exported for the badge')

  // 连续 3 个买装会话都推荐同一件后，第 4 个会话应让位给次优候选
  const perSession: string[][] = []
  for (let i = 1; i <= 4; i += 1) {
    const advice = buildShopAdvice(bundle, '111', {
      currentGold: 3200,
      isDead: true,
      respawnTimer: 14,
      gameTime: 900,
      ownedItemIds: tankOwned,
      enemies: [],
      trigger: 'dead',
      recommendationSessionId: `111:${i}`
    })
    assert.ok(advice !== null)
    perSession.push(advice.coreTargets.map((p) => p.id))
  }
  assert.ok(
    perSession.slice(0, 3).every((ids) => ids.includes('2524')),
    `first three sessions should keep recommending it: ${JSON.stringify(perSession)}`
  )
  assert.ok(
    !perSession[3].includes('2524'),
    `fourth consecutive session should rotate it out: ${JSON.stringify(perSession[3])}`
  )

  // 重置后应恢复推荐
  resetRecommendationFatigue()
  const afterReset = buildShopAdvice(bundle, '111', {
    currentGold: 3200,
    isDead: true,
    respawnTimer: 14,
    gameTime: 900,
    ownedItemIds: tankOwned,
    enemies: [],
    trigger: 'dead',
    recommendationSessionId: '111:1'
  })
  assert.ok(afterReset?.coreTargets.some((p) => p.id === '2524'))
})

test('counter alerts classify threats by champion identity, not by attack-speed items', () => {
  const { bundle } = loadRealBundle()
  resetRecommendationFatigue()

  const enemy = (name: string, itemIds: string[] = []) => ({
    rawChampionName: name,
    championName: name,
    level: 12,
    itemIds
  })
  const base = {
    currentGold: 3000,
    isDead: true,
    respawnTimer: 14,
    gameTime: 900,
    ownedItemIds: [] as string[],
    trigger: 'dead' as const
  }

  // 纳什之牙(3115) / 三相之力(3078) / 班德尔音管(2524) 都带 `as` 标签。
  // 全法系阵容即使出了这些装，也不该被判定成“物理威胁”并推护甲。
  const apTeam = [
    enemy('拉克丝', ['3115']),
    enemy('佐伊', ['3115']),
    enemy('维迦', ['3078']),
    enemy('安妮'),
    enemy('布兰德', ['2524'])
  ]
  const vsAp = buildShopAdvice(bundle, '111', { ...base, enemies: apTeam })
  assert.ok(vsAp !== null)
  assert.ok(
    !vsAp.counterAlerts.some((a) => a.kind === 'heavy_ad'),
    `all-AP comp raised a bogus physical threat alert: ${JSON.stringify(vsAp.counterAlerts.map((a) => a.kind))}`
  )
  assert.ok(vsAp.counterAlerts.some((a) => a.kind === 'heavy_ap'), 'all-AP comp should still raise the magic threat alert')

  // 全物理阵容仍要正常给出物理威胁预警
  const adTeam = ['薇恩', '亚索', '劫', '盖伦', '德莱文'].map((n) => enemy(n))
  const vsAd = buildShopAdvice(bundle, '111', { ...base, enemies: adTeam })
  assert.ok(vsAd !== null)
  assert.ok(vsAd.counterAlerts.some((a) => a.kind === 'heavy_ad'), 'all-AD comp must raise the physical threat alert')
})

test('champSelectAdvisor parses LCU session, formats real ARAM balance badges, and ranks bench with comp-fit', () => {
  const { bundle } = loadRealBundle()
  // Bundle must include real ARAM balance modifiers on heavily tuned champions (e.g., Sona 37 or Teemo 17)
  const modifiedCount = Object.values(bundle.heroes).filter((h) => Boolean(h.bal && Object.keys(h.bal).length > 0)).length
  assert.ok(modifiedCount >= 100, `Expected >= 100 heroes with ARAM balance modifiers, got ${modifiedCount}`)

  const balSample = formatBalanceBadges({ d: 0.9, t: 1.1, ah: -20 })
  assert.equal(balSample.verdict, '削弱')
  assert.equal(balSample.badges.length, 3)
  assert.ok(balSample.badges.every((b) => b.tone === 'nerf'))

  const buffSample = formatBalanceBadges({ d: 1.1, t: 0.9, ten: 1.2 })
  assert.equal(buffSample.verdict, '加强')
  assert.ok(buffSample.badges.every((b) => b.tone === 'buff'))

  const session = parseChampSelectSession({
    localPlayerCellId: 2,
    rerollsRemaining: 1,
    myTeam: [
      { cellId: 0, championId: 103, spell1Id: 4, spell2Id: 32 },
      { cellId: 1, championId: 99, spell1Id: 4, spell2Id: 21 },
      { cellId: 2, championId: 17, spell1Id: 4, spell2Id: 14 },
      { cellId: 3, championId: 22, spell1Id: 4, spell2Id: 7 },
      { cellId: 4, championId: 37, spell1Id: 4, spell2Id: 13 }
    ],
    benchChampions: [{ championId: 54 }, { championId: 238 }, { championId: 64 }]
  })
  assert.ok(session !== null)
  assert.equal(session.myChampionId, '17')
  assert.deepEqual(session.benchHeroIds, ['54', '238', '64'])

  const advice = buildChampSelectAdvice(bundle, session, '海克斯大乱斗')
  assert.ok(advice.myHero !== null)
  assert.equal(advice.myHero.id, '17')
  assert.equal(advice.teamAnalysis.tankCount, 0)
  assert.ok(advice.teamAnalysis.warnings.some((w) => w.includes('前排')))
  // Malphite (54) is a Tank -> should receive '补前排' compFitTag
  const malph = advice.benchRanked.find((b) => b.id === '54')
  assert.ok(malph !== undefined)
  assert.equal(malph.compFitTag, '补前排')
})

test('buildAdvisor fixes AP counter fallback (prefers Zhonyas over Zeke) and promotes augment synergy builds', () => {
  const { bundle } = loadRealBundle()

  // Twisted Fate (4, AP Mage) vs 4 AD enemies -> must recommend Zhonyas (3157), NOT Zeke (3050)
  const tfVsAd = buildShopAdvice(bundle, '4', {
    currentGold: 2800,
    isDead: true,
    respawnTimer: 15,
    gameTime: 600,
    ownedItemIds: [],
    enemies: [
      { rawChampionName: 'Caitlyn', championName: '凯特琳', level: 11, itemIds: [] },
      { rawChampionName: 'Jinx', championName: '金克丝', level: 11, itemIds: [] },
      { rawChampionName: 'Zed', championName: '劫', level: 11, itemIds: [] },
      { rawChampionName: 'Yasuo', championName: '亚索', level: 11, itemIds: [] },
      { rawChampionName: 'Lux', championName: '拉克丝', level: 11, itemIds: [] }
    ],
    trigger: 'dead'
  })
  assert.ok(tfVsAd !== null)
  const adAlert = tfVsAd.counterAlerts.find((a) => a.kind === 'heavy_ad')
  assert.ok(adAlert !== undefined, 'Expected heavy_ad counter alert for AP mage')
  assert.equal(adAlert.primaryItem.id, '3157')

  // Twisted Fate (4, AP Mage) vs 4 AP enemies -> prefers Banshee's Veil (3102) over cheap support MR/tank items
  const tfVsAp = buildShopAdvice(bundle, '4', {
    currentGold: 2800,
    isDead: true,
    respawnTimer: 15,
    gameTime: 600,
    ownedItemIds: [],
    enemies: [
      { rawChampionName: 'Ahri', championName: '阿狸', level: 11, itemIds: [] },
      { rawChampionName: 'Lux', championName: '拉克丝', level: 11, itemIds: [] },
      { rawChampionName: 'Syndra', championName: '辛德拉', level: 11, itemIds: [] },
      { rawChampionName: 'Xerath', championName: '泽拉斯', level: 11, itemIds: [] },
      { rawChampionName: 'Ashe', championName: '艾希', level: 11, itemIds: [] }
    ],
    trigger: 'dead'
  })
  assert.ok(tfVsAp !== null)
  const apAlert = tfVsAp.counterAlerts.find((a) => a.kind === 'heavy_ap')
  assert.ok(apAlert !== undefined)
  assert.equal(apAlert.primaryItem.id, '3102')

  // Augment-synergy build: picking augment '3081' on TF ('4') promotes hero_augment_items['4']['3081']
  const augName = bundle.augments['3081']?.n ?? ''
  const tfWithAug = buildShopAdvice(bundle, '4', {
    currentGold: 3200,
    isDead: true,
    respawnTimer: 15,
    gameTime: 500,
    ownedItemIds: [],
    enemies: [],
    selectedAugmentIds: ['3081'],
    trigger: 'dead'
  })
  assert.ok(tfWithAug !== null)
  assert.equal(tfWithAug.selectedAugments.length, 1)
  assert.equal(tfWithAug.selectedAugments[0].id, '3081')
  assert.ok(tfWithAug.coreTargets.length >= 1)
  assert.equal(tfWithAug.coreTargets[0].source, 'augment')
  assert.ok(tfWithAug.coreTargets[0].reason?.includes(augName))
})

test('assetUrls resolves valid Riot DDragon URLs safely and rejects traversal/invalid keys', () => {
  const { bundle } = loadRealBundle()

  const champ = resolveAssetTarget('champion', 'Yasuo', bundle.dd_version)
  assert.deepEqual(champ, {
    url: `https://ddragon.leagueoflegends.com/cdn/${bundle.dd_version}/img/champion/Yasuo.png`,
    cacheFile: 'champion/Yasuo.png',
    mime: 'image/png'
  })

  const splash = resolveAssetTarget('splash', 'TwistedFate', bundle.dd_version)
  assert.deepEqual(splash, {
    url: 'https://ddragon.leagueoflegends.com/cdn/img/champion/splash/TwistedFate_0.jpg',
    cacheFile: 'splash/TwistedFate_0.jpg',
    mime: 'image/jpeg'
  })

  const item = resolveAssetTarget('item', '3157', bundle.dd_version)
  assert.deepEqual(item, {
    url: `https://ddragon.leagueoflegends.com/cdn/${bundle.dd_version}/img/item/3157.png`,
    cacheFile: 'item/3157.png',
    mime: 'image/png'
  })

  const spell = resolveAssetTarget('spell', '32', bundle.dd_version)
  assert.deepEqual(spell, {
    url: `https://ddragon.leagueoflegends.com/cdn/${bundle.dd_version}/img/spell/SummonerSnowball.png`,
    cacheFile: 'spell/SummonerSnowball.png',
    mime: 'image/png'
  })

  // Security & validation checks
  assert.equal(resolveAssetTarget('champion', '../etc/passwd', '16.23.1'), null)
  assert.equal(resolveAssetTarget('item', 'abc', '16.23.1'), null)
  assert.equal(resolveAssetTarget('spell', '999', '16.23.1'), null)
  assert.equal(resolveAssetTarget('unknown', 'Yasuo', '16.23.1'), null)

  assert.equal(championIconUrl('Yasuo'), 'hex-asset://champion/Yasuo')
  assert.equal(championSplashUrl('Yasuo'), 'hex-asset://splash/Yasuo')
  assert.equal(itemIconUrl('3157'), 'hex-asset://item/3157')
  assert.equal(spellIconUrl('4'), 'hex-asset://spell/4')
  assert.equal(championIconUrl('../bad'), '')

  // Verify shared builders expose en / heroEn consistently
  const summary = getHeroCatalogSummary(bundle, '157')
  assert.equal(summary?.en, 'Yasuo')

  const shop = buildShopAdvice(bundle, '157', {
    currentGold: 1500,
    isDead: true,
    respawnTimer: 10,
    gameTime: 300,
    ownedItemIds: [],
    enemies: [],
    trigger: 'dead'
  })
  assert.equal(shop?.heroEn, 'Yasuo')
})

test('AD counter fallback prefers Mortal Reminder / AD MR items and ambiguous slots surface both candidates', () => {
  const { bundle } = loadRealBundle()

  // Corki (42, AD) vs heavy AP + heavy healing -> GW must pick Mortal Reminder (3033, NOT Thornmail 3075)
  // and heavy_ap must NOT pick dual-resist tank/support Bandleglass Pipe (2524)
  const corkiAdvice = buildShopAdvice(bundle, '42', {
    currentGold: 2200,
    isDead: true,
    respawnTimer: 18,
    gameTime: 720,
    ownedItemIds: [],
    enemies: [
      { rawChampionName: 'Ahri', championName: '阿狸', level: 12, itemIds: ['3153'] },
      { rawChampionName: 'Lux', championName: '拉克丝', level: 12, itemIds: ['3072'] },
      { rawChampionName: 'Syndra', championName: '辛德拉', level: 12, itemIds: ['3072'] },
      { rawChampionName: 'Soraka', championName: '索拉卡', level: 11, itemIds: [] },
      { rawChampionName: 'Aatrox', championName: '亚托克斯', level: 12, itemIds: ['3153'] }
    ],
    trigger: 'dead'
  })
  assert.ok(corkiAdvice !== null)
  const gwAlert = corkiAdvice.counterAlerts.find((a) => a.kind === 'healing')
  const mrAlert = corkiAdvice.counterAlerts.find((a) => a.kind === 'heavy_ap')
  assert.ok(gwAlert !== undefined, 'Expected healing counter alert for Corki')
  assert.equal(gwAlert.primaryItem.id, '3033')
  assert.ok(mrAlert !== undefined, 'Expected heavy_ap counter alert for Corki')
  assert.notEqual(mrAlert.primaryItem.id, '2524')

  // Ambiguous colliding title (罪恶快感 -> 1322 vs 3004) surfaces dual-candidate comparison
  const evals = evaluateAugmentSlots(
    bundle,
    '42',
    ['', '1373', '1077'],
    [false, false, false],
    0.005,
    [['1322', '3004'], null, null]
  )
  assert.equal(evals.length, 3)
  assert.equal(evals[0].ambiguousOptions?.length, 2)
  assert.ok(evals[0].name.includes('罪恶快感'))
  assert.ok(evals[0].reason.includes('罪恶快感'))
  assert.ok(evals[0].reason.includes('罪恶快感！'))
})

test('localClient extracts KDA, allies, and GameEnd result; matchReview summarizes history and builds prompts', () => {
  const { bundle } = loadRealBundle()

  const liveEnd = parseLiveClientPayload({
    gameData: { gameMode: 'KIWI', gameTime: 980 },
    activePlayer: { riotId: 'Me#CN1', currentGold: 950, level: 17 },
    allPlayers: [
      {
        riotId: 'Me#CN1',
        team: 'ORDER',
        championName: '库奇',
        rawChampionName: 'game_character_displayname_Corki',
        level: 17,
        scores: { kills: 14, deaths: 6, assists: 22 },
        items: [{ itemID: 6676, slot: 0 }]
      },
      {
        riotId: 'Mate#CN1',
        team: 'ORDER',
        championName: '蕾欧娜',
        rawChampionName: 'game_character_displayname_Leona',
        level: 16,
        scores: { kills: 3, deaths: 8, assists: 29 },
        items: []
      },
      {
        riotId: 'Enemy#CN1',
        team: 'CHAOS',
        championName: '索拉卡',
        rawChampionName: 'game_character_displayname_Soraka',
        level: 16,
        scores: { kills: 2, deaths: 9, assists: 21 },
        items: []
      }
    ],
    events: { Events: [{ EventName: 'GameStart' }, { EventName: 'GameEnd', Result: 'Win' }] }
  })
  assert.deepEqual(liveEnd.myScores, { kills: 14, deaths: 6, assists: 22 })
  assert.equal(liveEnd.gameResult, 'win')
  assert.equal(liveEnd.allies?.length, 2)
  assert.equal(liveEnd.enemies[0].deaths, 9)

  // Counter diagnosis flags missing GW against Soraka + double lifesteal enemies
  const missed = diagnoseMatchCounters(bundle, '42', ['6676', '3031'], [
    { heroId: '16', en: 'Soraka', name: '索拉卡', kills: 2, deaths: 7, assists: 20, itemIds: [] },
    { heroId: '266', en: 'Aatrox', name: '亚托克斯', kills: 10, deaths: 6, assists: 8, itemIds: ['3153', '3072'] }
  ])
  assert.ok(missed.some((m) => m.includes('重伤')))

  // Fixed when player buys Mortal Reminder (3033)
  const covered = diagnoseMatchCounters(bundle, '42', ['6676', '3033'], [
    { heroId: '16', en: 'Soraka', name: '索拉卡', kills: 2, deaths: 7, assists: 20, itemIds: [] },
    { heroId: '266', en: 'Aatrox', name: '亚托克斯', kills: 10, deaths: 6, assists: 8, itemIds: ['3153', '3072'] }
  ])
  assert.equal(covered.some((m) => m.includes('重伤')), false)

  // Summarize across 2 matches & build prompts
  const sampleMatches: MatchRecord[] = [
    {
      id: 'm1',
      startedAt: 1000,
      endedAt: 2000,
      durationSec: 980,
      patch: '16.23',
      heroId: '42',
      heroEn: 'Corki',
      heroName: '英勇投弹手',
      heroTitle: '库奇',
      result: 'win',
      kills: 14,
      deaths: 6,
      assists: 22,
      level: 17,
      finalGold: 800,
      unspentHighGoldDeaths: 0,
      finalItemIds: ['6676', '3033'],
      finalItemNames: ['收集者', '凡性的提醒'],
      allies: [],
      enemies: [],
      rounds: [
        {
          round: 1,
          offered: [
            { id: '1077', name: '灵魂虹吸', rarity: 1, verdict: '首推', deltaWinRate: 0.03, isBest: true },
            { id: '1373', name: '缩小引擎', rarity: 1, verdict: '可选', deltaWinRate: 0.01, isBest: false }
          ],
          pickedId: '1077',
          pickedName: '灵魂虹吸'
        }
      ],
      selectedAugments: [{ id: '1077', name: '灵魂虹吸', rarity: 1, round: 1 }],
      counterMissed: []
    },
    {
      id: 'm2',
      startedAt: 3000,
      endedAt: 4000,
      durationSec: 840,
      patch: '16.23',
      heroId: '4',
      heroEn: 'TwistedFate',
      heroName: '卡牌大师',
      heroTitle: '崔斯特',
      result: 'loss',
      kills: 5,
      deaths: 12,
      assists: 11,
      level: 15,
      finalGold: 3100,
      unspentHighGoldDeaths: 2,
      finalItemIds: ['6655'],
      finalItemNames: ['卢登的伙伴'],
      allies: [],
      enemies: [],
      rounds: [
        {
          round: 1,
          offered: [
            { id: '3081', name: '练级狂魔', rarity: 2, verdict: '首推', deltaWinRate: 0.04, isBest: true },
            { id: '2107', name: '濒死悟道', rarity: 2, verdict: '可选', deltaWinRate: 0.01, isBest: false }
          ],
          pickedId: '2107',
          pickedName: '濒死悟道'
        }
      ],
      selectedAugments: [{ id: '2107', name: '濒死悟道', rarity: 2, round: 1 }],
      counterMissed: missed
    }
  ]

  const summary = summarizeMatchHistory(sampleMatches)
  assert.equal(summary.totalMatches, 2)
  assert.equal(summary.wins, 1)
  assert.equal(summary.losses, 1)
  assert.equal(summary.winRate, 0.5)
  assert.equal(summary.followedBestRate, 0.5)
  assert.ok(summary.offlineTips.length >= 3)

  const singlePrompt = buildSingleMatchPrompt(sampleMatches[0], bundle)
  assert.ok(singlePrompt.includes('英勇投弹手'))
  assert.ok(singlePrompt.includes('灵魂虹吸'))
  assert.ok(!singlePrompt.includes('Me#CN1'))

  const macroPrompt = buildHistoryReviewPrompt(sampleMatches, summary)
  assert.ok(macroPrompt.includes('累计记录：2 局'))
  assert.ok(macroPrompt.includes('卡牌大师'))
})

test('lcuHistoryParser parses ranked tiers, nested CN LCU match list, 10-player detail, and augments', () => {
  const { bundle } = loadRealBundle()

  const ranks = parseRankedStats({
    queueMap: {
      RANKED_SOLO_5x5: { tier: 'DIAMOND', division: 'II', leaguePoints: 67, wins: 45, losses: 38 },
      RANKED_FLEX_SR: { tier: 'NONE', division: 'NA', leaguePoints: 0, wins: 0, losses: 0 }
    }
  })
  assert.equal(ranks.soloRank.tierCn, '璀璨钻石')
  assert.equal(ranks.soloRank.division, 'II')
  assert.equal(ranks.soloRank.lp, 67)
  assert.equal(ranks.soloRank.unranked, false)
  assert.equal(ranks.flexRank.unranked, true)

  const listPayload = {
    games: {
      games: [
        {
          gameId: 900112233,
          gameCreation: 1733590000000,
          gameDuration: 1050,
          queueId: 2400,
          gameMode: 'KIWI',
          participantIdentities: [
            { participantId: 1, player: { puuid: 'puuid-me', gameName: '测试召唤师', tagLine: '1234' } }
          ],
          participants: [
            {
              participantId: 1,
              teamId: 100,
              championId: 42,
              stats: {
                win: true,
                kills: 15,
                deaths: 5,
                assists: 20,
                champLevel: 18,
                item0: 6676,
                item1: 3031,
                item2: 3033,
                item6: 2052,
                totalDamageDealtToChampions: 41200,
                playerAugment1: 1077,
                playerAugment2: 3081
              }
            }
          ]
        }
      ]
    }
  }
  const parsedList = parseLcuMatchList(listPayload, 'puuid-me', bundle)
  assert.equal(parsedList.length, 1)
  assert.equal(parsedList[0].isKiwi, true)
  assert.equal(parsedList[0].heroId, '42')
  assert.deepEqual(parsedList[0].itemIds, ['6676', '3031', '3033'])
  assert.deepEqual(parsedList[0].augmentIds, ['1077', '3081'])

  const detailPayload = {
    gameId: 900112233,
    gameCreation: 1733590000000,
    gameDuration: 1050,
    queueId: 2400,
    gameMode: 'KIWI',
    teams: [
      { teamId: 100, win: 'Win' },
      { teamId: 200, win: 'Fail' }
    ],
    participantIdentities: [
      { participantId: 1, player: { puuid: 'puuid-me', gameName: '我方一号', tagLine: '1111' } },
      { participantId: 6, player: { puuid: 'puuid-enemy', gameName: '敌方大爹', tagLine: '9999' } }
    ],
    participants: [
      {
        participantId: 1,
        teamId: 100,
        championId: 42,
        stats: {
          win: true,
          kills: 15,
          deaths: 5,
          assists: 20,
          item0: 6676,
          item1: 3033,
          totalDamageDealtToChampions: 41200,
          playerAugment1: 1077,
          playerAugment2: 3081
        }
      },
      {
        participantId: 6,
        teamId: 200,
        championId: 103,
        stats: {
          win: false,
          kills: 11,
          deaths: 9,
          assists: 14,
          item0: 6655,
          totalDamageDealtToChampions: 33500
        }
      }
    ]
  }
  const detail = parseLcuGameDetail(detailPayload, bundle)
  assert.ok(detail !== null)
  assert.equal(detail.team100Win, true)
  assert.equal(detail.team100[0].puuid, 'puuid-me')
  assert.equal(detail.team100[0].playerName, '我方一号#1111')
  assert.equal(detail.team200[0].puuid, 'puuid-enemy')
  assert.equal(detail.team200[0].playerName, '敌方大爹#9999')

  const rec = buildMatchRecordFromCloudDetail(detail, 'puuid-me', bundle)
  assert.ok(rec !== null)
  assert.equal(rec.gameId, 900112233)
  assert.equal(rec.result, 'win')
  assert.equal(rec.selectedAugments.length, 2)
  assert.equal(rec.enemies.length, 1)
})

test('matchReview computes bounded performance score, MVP, streak, and getAugmentCatalogIndex aggregates all 237 augments', () => {
  const { bundle } = loadRealBundle()

  const winScore = computeMatchPerformanceScore({
    kills: 15,
    deaths: 4,
    assists: 22,
    result: 'win',
    damageShare: 0.31,
    killParticipation: 0.78
  })
  const lossScore = computeMatchPerformanceScore({
    kills: 2,
    deaths: 14,
    assists: 6,
    result: 'loss',
    damageShare: 0.11,
    killParticipation: 0.32
  })
  assert.ok(winScore >= 75 && winScore <= 99.9)
  assert.ok(lossScore >= 30 && lossScore < 55)
  assert.ok(winScore > lossScore)

  const baseMatch: MatchRecord = {
    id: 'm_score_1',
    startedAt: 1733591000000,
    endedAt: 1733592000000,
    durationSec: 1000,
    patch: bundle.patch,
    heroId: '42',
    heroEn: 'Corki',
    heroName: '英勇投弹手',
    heroTitle: '库奇',
    result: 'win',
    kills: 16,
    deaths: 4,
    assists: 20,
    damageDealt: 45000,
    level: 18,
    finalGold: 800,
    unspentHighGoldDeaths: 0,
    finalItemIds: ['6676'],
    finalItemNames: ['收集者'],
    allies: [
      { heroId: '42', en: 'Corki', name: '英勇投弹手', kills: 16, deaths: 4, assists: 20, damageDealt: 45000, teamId: 100, itemIds: [] },
      { heroId: '89', en: 'Leona', name: '蕾欧娜', kills: 3, deaths: 8, assists: 26, damageDealt: 18000, teamId: 100, itemIds: [] }
    ],
    enemies: [],
    rounds: [],
    selectedAugments: [],
    counterMissed: []
  }

  const enriched = enrichMatchRecordMetrics(baseMatch)
  assert.equal(enriched.teamSide, 'blue')
  assert.equal(enriched.isMvp, true)
  assert.ok((enriched.perfScore ?? 0) >= 75)
  assert.ok((enriched.damageShare ?? 0) > 0.65)
  assert.ok((enriched.killParticipation ?? 0) > 0.9)

  const sum = summarizeMatchHistory([
    enriched,
    { ...enriched, id: 'm_score_2', startedAt: 1733580000000 }
  ])
  assert.equal(sum.winStreak, 2)
  assert.equal(sum.blueGames, 2)
  assert.ok((sum.avgScore ?? 0) >= 75)

  const augCatalog = getAugmentCatalogIndex(bundle)
  assert.equal(augCatalog.length, Object.keys(bundle.augments).length)
  assert.ok(augCatalog[0].games > 0)
  assert.ok(augCatalog[0].wilsonLower >= augCatalog[augCatalog.length - 1].wilsonLower)
})

test('declarative item rules gate off-archetype, utility and unpurchasable items, and upgrade augments force their target', () => {
  const { bundle } = loadRealBundle()
  const rules = bundle.item_rules
  assert.ok(rules, 'item_rules.json should be present and attached to the bundle')
  const base = {
    currentGold: 4000,
    isDead: true,
    respawnTimer: 15,
    gameTime: 900,
    ownedItemIds: [] as string[],
    enemies: [],
    trigger: 'dead' as const
  }

  // 规则表自洽：老版重复项归一到正版、不可购买项与授予目标都能对上装备表
  assert.equal(rules!.id_alias['773031'], '3031')
  assert.ok(rules!.non_purchasable.includes('773031'))
  assert.ok(!rules!.non_purchasable.includes('3031'))
  for (const ids of Object.values(rules!.grants)) {
    for (const id of ids) assert.ok(bundle.items[id], `grants 指向了不存在的装备 ${id}`)
  }
  assert.deepEqual(rules!.grants['1336'], ['3031'])

  // 法师（安妮）不得被推物理装，且每条推荐都要留下"门派门控通过"的痕迹
  resetRecommendationFatigue()
  const annie = buildShopAdvice(bundle, '1', base)
  assert.ok(annie && annie.coreTargets.length === 3)
  for (const plan of annie.coreTargets) {
    assert.notEqual(rules!.school[plan.id], 'ad', `安妮不该被推物理装：${plan.name}`)
    assert.equal(plan.gates?.find((g) => g.id === 'school')?.status, 'passed')
  }

  // 提莫没有辅助定位，不得被推月石/流水法杖这类辅助功能装
  resetRecommendationFatigue()
  const teemo = buildShopAdvice(bundle, '17', base)
  assert.ok(teemo)
  for (const plan of teemo.coreTargets) {
    assert.ok(!rules!.support_only.includes(plan.id), `辅助功能装不该给提莫：${plan.name}`)
  }

  // 法系刺客（萨科）按实际出装判为法系，不能被物理门控清空推荐
  resetRecommendationFatigue()
  const shaco = buildShopAdvice(bundle, '35', base)
  assert.ok(shaco && shaco.coreTargets.length === 3, '法系刺客必须仍有 3 条推荐')

  // 「升级：无尽之刃」→ 首位必为无尽之刃，且走 grant 门控（不看样本）
  resetRecommendationFatigue()
  const ashe = buildShopAdvice(bundle, '22', { ...base, selectedAugmentIds: ['1336'] })
  assert.ok(ashe)
  assert.equal(ashe.coreTargets[0].id, '3031')
  assert.match(ashe.coreTargets[0].reason ?? '', /升级：无尽之刃/)
  assert.equal(ashe.coreTargets[0].gates?.[0]?.id, 'grant')

  // 定位冲突的核心装整组回退：沃里克不再出法系核心三件
  resetRecommendationFatigue()
  const warwick = buildShopAdvice(bundle, '19', base)
  assert.ok(warwick && warwick.coreTargets.length === 3)
  for (const plan of warwick.coreTargets) {
    assert.equal(rules!.school[plan.id] === 'ap' && plan.source === 'core', false, `沃里克核心装不应是法系装：${plan.name}`)
    assert.equal(plan.gates?.filter((g) => g.status === 'failed').length ?? 0, 0)
  }
})

test('synergy ranking uses relative lift, core plans carry pick rate, and overridden frees evidence-backed off-archetype builds', () => {
  const { bundle } = loadRealBundle()
  const base = {
    currentGold: 4000,
    isDead: true,
    respawnTimer: 15,
    gameTime: 900,
    ownedItemIds: [] as string[],
    enemies: [],
    trigger: 'dead' as const
  }

  // 联动：角标必须是 lift（相对对照组），不是把绝对胜率当增益
  const augId = Object.keys(bundle.hero_augment_items['1'] ?? {})[0]
  resetRecommendationFatigue()
  const annie = buildShopAdvice(bundle, '1', { ...base, selectedAugmentIds: [augId] })
  const synergyTop = annie!.coreTargets[0]
  assert.equal(synergyTop.source, 'augment')
  assert.equal(typeof synergyTop.sampleLift, 'number')
  assert.equal(typeof synergyTop.controlWinRate, 'number')
  assert.match(synergyTop.reason ?? '', /比不选高/)
  // 联动样本口径应是「本英雄 + 本强化」，而不是英雄全局 hero_items
  const synergyRow = bundle.hero_augment_items['1'][augId].find((r) => r[0] === synergyTop.id)!
  assert.equal(synergyTop.sampleGames, synergyRow[1])

  // 核心装：带选择率，且选择率是整组的百分比
  resetRecommendationFatigue()
  const ashe = buildShopAdvice(bundle, '22', base)
  const corePlan = ashe!.coreTargets.find((p) => p.source === 'core')!
  assert.ok(corePlan.pickRate !== undefined && corePlan.pickRate > 0 && corePlan.pickRate < 1)

  // overridden：塞拉斯的 AD 核心装（20,474 局 56.7%）不该再被定位门控杀掉
  resetRecommendationFatigue()
  const sylas = buildShopAdvice(bundle, '517', base)
  assert.ok(sylas && sylas.coreTargets.length === 3)
  const adCore = sylas.coreTargets.filter((p) => bundle.item_rules!.school[p.id] === 'ad')
  assert.ok(adCore.length >= 2, '塞拉斯应恢复物理核心装路线')
  for (const plan of adCore) {
    const school = plan.gates?.find((g) => g.id === 'school')
    assert.equal(school?.status, 'overridden')
    assert.match(school!.reason, /按证据放行/)
  }
  // 放行必须有证据：不能把没有本方样本的冲突装也放进来
  assert.equal(sylas.coreTargets.filter((p) => p.gates?.some((g) => g.status === 'failed')).length, 0)

  // 空结果兜底：抹掉某英雄全部统计后，仍要给推荐并说明原因
  const lean = structuredClone(bundle) as BundleData
  lean.hero_items['517'] = []
  lean.core_builds['517'] = []
  lean.hero_augment_items['517'] = {}
  resetRecommendationFatigue()
  const fallback = buildShopAdvice(lean, '517', base)
  assert.ok(fallback && fallback.coreTargets.length > 0, '统计缺失时必须回退到流派通用装')
  assert.ok((fallback.notes?.length ?? 0) > 0, '兜底必须明文说明')
  for (const plan of fallback.coreTargets) {
    assert.notEqual(bundle.item_rules!.school[plan.id], 'ad', `法系兜底不该给物理装：${plan.name}`)
    assert.equal(plan.sampleGames, undefined)
  }
})

test('P1-5: enemy damage tiers read 0.6/0.4, and only rewrite the 3rd core slot with 2 completed items', () => {
  const { bundle } = loadRealBundle()
  const enemy = (hid: string, kills = 5, assists = 10) => {
    const h = bundle.heroes[hid]
    return {
      rawChampionName: h.en,
      championName: h.n,
      level: 15,
      kills,
      assists,
      itemIds: [] as string[]
    }
  }

  // 四个法师 + 一个射手 → 法伤为主
  const magicComp = ['1', '99', '103', '517', '222'].map((h) => enemy(h))
  const magicRead = readEnemyDamage(bundle, magicComp)!
  assert.equal(magicRead.tier, 'magic')
  assert.ok(magicRead.magicShare >= 0.6)
  assert.equal(magicRead.source, 'item_share_clamped')
  assert.equal(magicRead.perEnemy.length, 5)
  assert.equal(tierResistTag(magicRead.tier), 'mr')

  // 四个物理 + 一个法师 → 物伤为主；三三开 → 均衡（不参与改写）
  const physRead = readEnemyDamage(bundle, ['86', '64', '222', '157', '1'].map((h) => enemy(h)))!
  assert.equal(physRead.tier, 'phys')
  assert.equal(tierResistTag(physRead.tier), 'arm')
  const mixedRead = readEnemyDamage(bundle, ['1', '99', '86', '222', '202'].map((h) => enemy(h)))!
  assert.equal(mixedRead.tier, 'mixed')
  assert.equal(tierResistTag(mixedRead.tier), null)

  const base = {
    currentGold: 5000,
    isDead: true,
    respawnTimer: 15,
    gameTime: 900,
    trigger: 'dead' as const,
    enemies: magicComp
  }

  // 空手：只给读数，不改写（第一件还没成型就改抗性会毁节奏）
  resetRecommendationFatigue()
  const early = buildShopAdvice(bundle, '1', { ...base, ownedItemIds: [] })!
  assert.equal(early.damageRead?.tier, 'magic')
  assert.equal(early.damageRead?.rewrite, undefined)

  // 两件成型装：第 3 件换魔抗，并在 notes 里写明替代关系（来源标注"估算"）
  resetRecommendationFatigue()
  const late = buildShopAdvice(bundle, '1', { ...base, ownedItemIds: ['6653', '6655'] })!
  const rewrite = late.damageRead?.rewrite
  assert.ok(rewrite, '两件成型后应触发对位改写')
  assert.ok(bundle.items[rewrite!.toId].t.includes('mr'), `改写的目标必须是魔抗装：${rewrite!.toName}`)
  assert.ok(late.coreTargets.some((p) => p.id === rewrite!.toId))
  assert.ok((late.notes ?? []).some((n) => n.includes('对位微调') && n.includes('估算')))

  // 均衡阵容即使凑齐两件也不改写（corr 只有 0.26，少改胜过多改）
  resetRecommendationFatigue()
  const mixed = buildShopAdvice(bundle, '1', {
    ...base,
    ownedItemIds: ['6653', '6655'],
    enemies: ['1', '99', '86', '222', '202'].map((h) => enemy(h))
  })!
  assert.equal(mixed.damageRead?.rewrite, undefined)

  // 本地实测：同一英雄攒够 12 局后，读数改用实测占比并标 lcu_damage
  const localRecords = Array.from({ length: 15 }, (_, i) => ({
    heroId: '1',
    physDamageDealt: 700,
    magicDamageDealt: 300,
    allies: [],
    enemies: [],
    isSample: i === 14
  })) as unknown as MatchRecord[]
  const localProfiles = deriveLocalDamageProfiles(localRecords)
  assert.equal(localProfiles['1'].games, 14)
  assert.ok(Math.abs(localProfiles['1'].magicShare - 0.3) < 1e-6)
  const localRead = readEnemyDamage(bundle, magicComp, localProfiles)!
  // 5 名敌人里只有安妮攒够实测 → 只能标"部分实测"，标成 lcu_damage 就是夸大
  assert.equal(localRead.source, 'partial_lcu_damage')
  assert.equal(localRead.measuredCount, 1)
  assert.equal(localRead.sampleGames, 14)
  assert.ok(localRead.magicShare < magicRead.magicShare, '实测 30% 魔伤应拉低估算占比')
})

test('P1-7: hex score maps pool percentile into 0-100 and the five-tier semantics', () => {
  // 纯函数口径：池内第一必须落"夯"，中位落"NPC"，池底落"拉完了"，样本不足恒为 null
  const best = hexScoreFromRank(1, 50, 5000)!
  const mid = hexScoreFromRank(25, 50, 5000)!
  const worst = hexScoreFromRank(50, 50, 5000)!
  assert.ok(best > mid && mid > worst)
  assert.ok(best >= 85 && best <= 99)
  assert.ok(mid >= 48 && mid < 63)
  assert.ok(worst < 48)
  assert.equal(hexTierOf(best), '夯')
  assert.equal(hexTierOf(90), '夯')
  assert.equal(hexTierOf(84), '顶级')
  assert.equal(hexTierOf(72), '人上人')
  assert.equal(hexTierOf(62), 'NPC')
  assert.equal(hexTierOf(47), '拉完了')
  assert.equal(hexScoreFromRank(1, 50, 99), null)
  assert.equal(hexTierOf(null), '样本过少')
  // 分数限制在 5..99，且同一池内单调不增
  let prev = 100
  for (let r = 1; r <= 40; r++) {
    const sc = hexScoreFromRank(r, 40, 1000)!
    assert.ok(sc >= 5 && sc <= 99)
    assert.ok(sc <= prev)
    prev = sc
  }

  // 集成口径：三卡评估必须带分数，且与稀有度排名一致
  const { bundle } = loadRealBundle()
  const topIds = Object.entries(bundle.hero_augments['1'])
    .sort((a, b) => b[1][0] - a[1][0])
    .slice(0, 4)
    .map(([aid]) => aid)
  const slots = evaluateAugmentSlots(bundle, '1', topIds.slice(0, 3), [false, false, false])
  assert.equal(slots.length, 3)
  for (const slot of slots) {
    assert.ok(slot.hexScore !== null, `${slot.name} 应带分数`)
    assert.ok(slot.hexScore! >= 5 && slot.hexScore! <= 99)
    assert.equal(slot.hexTier, hexTierOf(slot.hexScore))
  }
})

test('P1-9: comp structure reports gaps/overloads and hard-gates non-frontline bench picks', () => {
  const { bundle } = loadRealBundle()
  // 4 法系 + 1 物理，纯法师阵容：法系溢出、缺前排
  const session = parseChampSelectSession({
    localPlayerCellId: 2,
    rerollsRemaining: 1,
    myTeam: [
      { cellId: 0, championId: 103, spell1Id: 4, spell2Id: 32 },
      { cellId: 1, championId: 99, spell1Id: 4, spell2Id: 21 },
      { cellId: 2, championId: 1, spell1Id: 4, spell2Id: 14 },
      { cellId: 3, championId: 517, spell1Id: 4, spell2Id: 7 },
      { cellId: 4, championId: 222, spell1Id: 4, spell2Id: 13 }
    ],
    benchChampions: [{ championId: 54 }, { championId: 101 }, { championId: 22 }, { championId: 89 }]
  })!
  const advice = buildChampSelectAdvice(bundle, session, '海克斯大乱斗')
  assert.ok(advice.teamAnalysis.overloads.some((o) => o.includes('法系')))
  assert.ok(advice.teamAnalysis.gaps.includes('前排'))
  assert.ok(advice.teamAnalysis.summary.includes('补位优先'))

  // 硬门：缺前排时，非前排候补一律置底，坦克（墨菲特 54）必须排第一
  const first = advice.benchRanked[0]
  assert.ok(['54', '89'].includes(first.id), `缺前排时坦克应排第一，实际是 ${first.name}`)
  assert.ok(first.fitReasons?.includes('补前排'))
  const nonFront = advice.benchRanked.filter((b) => b.id !== '54' && b.id !== '89')
  assert.ok(nonFront.length > 0)
  for (const b of nonFront) {
    assert.equal(b.hardGate, true, `${b.name} 应被硬门置底`)
  }
  // 已有法系溢出时，候补法师不该再被标成"补法伤"（补位理由必须来自真实缺口）
  const mage = advice.benchRanked.find((b) => b.id === '101')
  assert.ok(mage !== undefined)
  assert.ok(!(mage!.fitReasons ?? []).some((r) => r.includes('法伤')), '法系已溢出，不该再补法伤')
})

test('P0: 核心装选品按 Wilson 下界排序，但重合度仍是第一排序键', () => {
  const { bundle } = loadRealBundle()
  // 两条都通过门控的真装，只改样本量：第一条 53.3%/1200 局，第二条 52.0%/30000 局。
  // 点估计第一条高，Wilson 下界第二条高 —— 旧逻辑"取列表第一条"会选错。
  const idsA = ['3118', '6653', '3116']
  const idsB = ['3118', '6653', '4645']
  const patched = {
    ...bundle,
    core_builds: {
      ...bundle.core_builds,
      '1': [
        [idsA, 1200, 640, 500],
        [idsB, 30000, 15600, 400]
      ]
    }
  } as unknown as BundleData

  const pick = pickCoreBuild(patched, '1', [])
  assert.equal(pick.coreEntries.length, 2)
  assert.ok(pick.coreEntries[0].strictOk && pick.coreEntries[1].strictOk, '两条都应通过门控')
  const rateA = pick.coreEntries[0].wins / pick.coreEntries[0].games
  const rateB = pick.coreEntries[1].wins / pick.coreEntries[1].games
  assert.ok(rateA > rateB, '前置条件：第一条点估计更高')
  assert.ok(pick.coreEntries[1].wilsonLower > pick.coreEntries[0].wilsonLower, '前置条件：第二条下界更高')
  assert.equal(pick.chosenEntry?.games, 30000, '应按 Wilson 下界选大样本那条')

  // 玩家已经买了第一条独有的 3116：重合度必须先赢回来，哪怕它的下界更低
  const owned = pickCoreBuild(patched, '1', ['3116'])
  assert.equal(owned.chosenEntry?.games, 1200, '重合度是第一个排序键，应压过 Wilson')
})

test('P1: 缺前排但前排胜率代价过大时，硬门降级为提示而不是把候补核心沉底', () => {
  const { bundle } = loadRealBundle()
  // 全场无前排：103/99/1/517 都是法系，222 是射手 → frontCount 0
  const mkSession = (bench: number[]) =>
    parseChampSelectSession({
      localPlayerCellId: 2,
      rerollsRemaining: 1,
      myTeam: [
        { cellId: 0, championId: 103, spell1Id: 4, spell2Id: 32 },
        { cellId: 1, championId: 99, spell1Id: 4, spell2Id: 21 },
        { cellId: 2, championId: 1, spell1Id: 4, spell2Id: 14 },
        { cellId: 3, championId: 517, spell1Id: 4, spell2Id: 7 },
        { cellId: 4, championId: 222, spell1Id: 4, spell2Id: 13 }
      ],
      benchChampions: bench.map((championId) => ({ championId }))
    })!

  // 情形一：唯一前排 奎桑提 44.9%，最强非前排 崔斯特 56.6% —— 差 11.8pp，远超 3pp 封顶
  const expensive = buildChampSelectAdvice(bundle, mkSession([897, 4]), '海克斯大乱斗')
  assert.ok(expensive.teamAnalysis.gaps.includes('前排'), '仍要报缺前排')
  assert.ok(
    expensive.teamAnalysis.warnings.some((w) => w.includes('缺前排') && w.includes('不再沉底')),
    `应给出代价提示，实际 ${JSON.stringify(expensive.teamAnalysis.warnings)}`
  )
  const tf = expensive.benchRanked.find((b) => b.id === '4')
  assert.notEqual(tf?.hardGate, true, '代价过大时不该把高胜率核心沉底')
  assert.equal(expensive.benchRanked[0]?.id, '4', '此时应按胜率把崔斯特排第一')

  // 情形二：前排 盖伦 45.4% 对 佐伊 47.3%，只差 1.9pp —— 在封顶内，硬门照旧生效
  const cheap = buildChampSelectAdvice(bundle, mkSession([86, 142]), '海克斯大乱斗')
  const zoe = cheap.benchRanked.find((b) => b.id === '142')
  assert.equal(zoe?.hardGate, true, '代价不到 3pp 时仍要沉底非前排')
  assert.equal(cheap.benchRanked[0]?.id, '86', '此时坦克必须排第一')
})

test('P1: 定位不符是唯一拦路门时，2000 局 + 5pp 的本方证据可以救回核心装（赛娜）', () => {
  const { bundle } = loadRealBundle()
  // 赛娜（235）标签是射手+辅助，三分类只能判成 ad；她三套核心装都含花晓之剑（法系装），
  // 全部只卡在 school 上，胜率 58.61% / 56.77% / 54.42% 比英雄整体 47.19% 高 7~11pp。
  // 改前：5000 局门槛把三套全拦死 → 赛娜没有任何核心装推荐，只能落到通用装兜底。
  const pick = pickCoreBuild(bundle, '235', [])
  assert.equal(pick.coreEntries.length, 3)
  assert.ok(
    pick.coreEntries.every((e) => !e.strictOk),
    '前置条件：三套都不合规（都含法系装）'
  )
  assert.ok(
    pick.coreEntries.every((e) => e.overridden),
    '三套都应按放宽档被本方证据放行'
  )
  assert.deepEqual(
    pick.chosenEntry?.ids,
    ['3087', '124011', '6617'],
    '应选 Wilson 下界最高的那套，而不是列表第一条'
  )
  // 不钉死具体局数：上游是**累计窗口**，seq 24→25 这一批样本直接翻倍（3629→7428）。
  // 真正要守的是"选的是下界最高那套"和"样本够放宽档门槛"，这两条不随数据更新失效。
  assert.equal(
    pick.chosenEntry?.wilsonLower,
    Math.max(...pick.coreEntries.map((e) => e.wilsonLower)),
    '选择依据必须是 Wilson 下界，不是点估计或列表顺序'
  )
  assert.ok(
    (pick.chosenEntry?.games ?? 0) >= 2000,
    `放宽档要求 2000 局以上，实际 ${pick.chosenEntry?.games}`
  )
  assert.ok(pick.coreOwnEvidence, '证据必须带回界面，说明为什么推荐了"定位不符"的装')

  // 放宽档不能退化成"胜率高就放行"：同样只卡 school、同样 +11pp，但样本压到 1500 局必须拒绝
  const thin = {
    ...bundle,
    core_builds: { ...bundle.core_builds, '235': [[['3087', '124011', '6617'], 1500, 880, 341]] }
  } as unknown as BundleData
  assert.equal(
    pickCoreBuild(thin, '235', []).chosenEntry,
    undefined,
    '1500 局低于放宽档的 2000 局门槛，不能放行'
  )
})

test('P1: 定位判定不能只看 Wilson 排在前面的 8 件（贾克斯 / 蒙多）', () => {
  const { bundle } = loadRealBundle()
  // hero_items 由管线按 Wilson 下界降序取前 10 发布，大样本装备的下界被收敛压到约 0.515，
  // 必然垫底：贾克斯的死亡之舞 62.8 万局排第 10、蒙多的振奋盔甲 92.2 万局排第 9，
  // 截前 8 条正好把它们丢掉，于是"买得最多的那件"从不参与定位判断。
  assert.equal(inferHeroArchetype(bundle, '24'), 'ad', '贾克斯 83% 的购买是物理装，不该判成法系位')
  assert.equal(inferHeroArchetype(bundle, '36'), 'tank', '蒙多 95% 的购买是防御装，不该判成物理位')

  // 贾克斯：改判前三套核心装全卡在"物理装与法系输出位不符"，只能退化成推 AP 通用装。
  // 现在三套里有 1 套本来就是法系（裂隙制造者），所以"三套全严格过门"不再成立——
  // 这条断言的意图是"物理那两套必须过"、"首选必须是物理套"，跟着数据调整但意图不变。
  const jax = pickCoreBuild(bundle, '24', [])
  const jaxSchoolOf = (ids: string[]): string[] => ids.map((id) => bundle.item_rules!.school[id] ?? 'neutral')
  assert.equal(
    jax.coreEntries.filter((e) => e.strictOk).length,
    jax.coreEntries.filter((e) => !jaxSchoolOf(e.ids).includes('ap')).length,
    '严格过门的必须正好是"不含法系成装"的那几套：判成物理位后不该再有物理套被拦'
  )
  assert.ok(jax.chosenEntry, '贾克斯必须有核心装可选')
  assert.ok(
    !jaxSchoolOf(jax.chosenEntry!.ids).includes('ap'),
    `首选不该是法系那套，实际 ${jax.chosenEntry!.ids.join('+')}`
  )
  assert.ok(
    jax.chosenEntry!.ids.includes('6333'),
    `应选出物理核心（死亡之舞），实际 ${jax.chosenEntry!.ids.join('+')}`
  )

  // 蒙多：核心装本来就过门，改判只影响对位告警——坦克不该被推穿甲（公理圆弧 6696）
  const mkEnemy = (id: string) => ({
    rawChampionName: bundle.heroes[id].en,
    championName: bundle.heroes[id].n,
    level: 15,
    itemIds: [] as string[]
  })
  const vsTanks = buildShopAdvice(bundle, '36', {
    currentGold: 3000,
    isDead: false,
    respawnTimer: 0,
    gameTime: 600,
    ownedItemIds: [],
    enemies: ['897', '54', '111', '14', '86'].map(mkEnemy),
    trigger: 'manual'
  })
  const alertIds = (vsTanks?.counterAlerts ?? []).map((a) => a.primaryItem.id)
  assert.ok(!alertIds.includes('6696'), `前排多时不该给坦克推穿甲装，实际告警 ${JSON.stringify(alertIds)}`)

  // 守卫：分母是"已发布样本"，别让三系里的极小占比冒充定位。
  // 洛的坦克装只占全部购买 6%（4671 局 / 7.4 万局），靠 Tank/Fighter 标签守卫必须挡住。
  assert.equal(inferHeroArchetype(bundle, '497'), 'ad', '洛不该因为一件深渊面具被判成前排')
  // 标签优先也不能因为"数据说他是法系"就改：艾希 93% 的购买是法系装，但交回数据判定后
  // 推荐胜率从 47.2% 掉到 42.3%（购买量 ≠ 最优解），弗拉基米尔则直接变成无推荐。
  assert.equal(inferHeroArchetype(bundle, '22'), 'ad', '艾希必须保持物理位')
})

test('P1-7b: catalog index shares one 0-100 scale inside each rarity pool', () => {
  const { bundle } = loadRealBundle()
  const rows = getAugmentCatalogIndex(bundle)
  assert.ok(rows.length > 200, `图鉴应有 200+ 条，实际 ${rows.length}`)
  for (const r of rows) {
    assert.equal(r.hexTier, hexTierOf(r.hexScore), `${r.name} 五档与分数不一致`)
    if (r.games >= 100) {
      assert.ok(r.hexScore !== null && r.hexScore >= 5 && r.hexScore <= 99)
    }
  }
  // 池内分位：每个稀有度池里 wilsonLower 排第一的那条，必须是该池最高分
  for (const rarity of [0, 1, 2] as const) {
    const pool = rows.filter((r) => r.rarity === rarity)
    if (pool.length < 2) continue
    const top = [...pool].sort((a, b) => b.wilsonLower - a.wilsonLower)[0]
    if (top.games < 100) continue
    const maxPool = Math.max(...pool.map((r) => r.hexScore ?? 0))
    assert.equal(top.hexScore, maxPool, `稀有度 ${rarity} 池内第一应为最高分`)
    assert.ok(top.hexScore! >= 85, `池内第一应落"夯"，实际 ${top.hexScore}`)
  }
})

test('P1-5b: fallback prior keeps Marksman+Mage heroes out of the mage clamp', () => {
  const { bundle } = loadRealBundle()
  const stripped = { ...bundle, hero_damage_profile: undefined } as BundleData
  // 烬(202)/卡莎(145) 在 DDragon 同时是 Marksman+Mage；兜底先验必须是中性值，
  // 否则随包画像缺失时他们会按 Mage 拿 0.88，敌方有烬就又去堆魔抗了
  for (const hid of ['202', '145']) {
    const share = heroMagicShare(stripped, hid)
    assert.ok(share > 0.3 && share < 0.6, `${bundle.heroes[hid].n} 兜底先验应在中性区间，实际 ${share}`)
  }
  assert.ok(heroMagicShare(stripped, '1') >= 0.85, '纯法师仍应按 Mage 先验')
  // 盖伦是 Fighter+Tank，标签优先级里 Tank 先于 Fighter（与管线 _DAMAGE_TAG_PRIORITY 同序）→ 0.30
  assert.ok(heroMagicShare(stripped, '86') <= 0.35, '盖伦兜底先验应偏低')
})

test('P0-1: live scan only accepts known augment ids and never reads items/scores', () => {
  const known = new Set(['1353', '3118', '1116', '1020'])
  // 1) 标准形态：对象数组 + augmentId
  assert.deepEqual(
    extractDetectedAugmentIds({ playerAugments: [{ augmentId: 1353 }, { augmentId: '3118' }] }, known).sort(),
    ['1353', '3118']
  )
  // 2) 裸 id 数组
  assert.deepEqual(extractDetectedAugmentIds({ playerAugments: [1116, '1020'] }, known).sort(), ['1020', '1116'])
  // 3) 未收录的新强化直接丢弃（不猜）
  assert.deepEqual(extractDetectedAugmentIds({ playerAugments: [{ augmentId: 9999 }] }, known), [])
  // 4) 装备与强化 id 有 37 个重叠 —— items/scores 里的同号不能被当强化
  assert.deepEqual(
    extractDetectedAugmentIds({ items: [{ itemId: 1353, id: 1353 }], scores: { kills: 3118 } }, known),
    []
  )
  // 5) 字段改名/加后缀 + 中间多包一层，仍能捞到
  assert.deepEqual(extractDetectedAugmentIds({ PlayerAugmentsV2: { list: [1353] } }, known), ['1353'])
  // 6) 异常输入
  assert.deepEqual(extractDetectedAugmentIds(null, known), [])
  assert.deepEqual(extractDetectedAugmentIds({}, known), [])
  assert.deepEqual(extractDetectedAugmentIds({ playerAugments: [] }, known), [])
})

test('P0-2: cloud merge keeps local rounds and fills picked augments / damage', () => {
  const local = {
    id: 'm_1', gameId: 401223313298, source: 'live2999', startedAt: 1, endedAt: 2, durationSec: 900,
    patch: '16.23', heroId: '1', heroEn: 'Annie', heroName: '安妮', heroTitle: '黑暗之女',
    result: 'unknown', kills: 0, deaths: 0, assists: 0, level: 18, finalGold: 0,
    unspentHighGoldDeaths: 0, finalItemIds: [], finalItemNames: [], allies: [], enemies: [],
    rounds: [{ round: 1, offered: [{ id: '1353', name: '坦克引擎', rarity: 1, verdict: '首推', deltaWinRate: 0.01, isBest: true }], pickedId: null, pickedName: null }],
    selectedAugments: [], counterMissed: [{ kind: 'grievous', text: '未补重伤' }]
  } as unknown as MatchRecord
  const cloud = {
    ...local, id: 'lcu_401223313298', source: 'lcu_cloud', result: 'win', kills: 10, deaths: 4, assists: 20,
    damageDealt: 30000, physDamageDealt: 9000, magicDamageDealt: 21000,
    finalItemIds: ['6653'], finalItemNames: ['兰德里的折磨'],
    selectedAugments: [{ id: '1353', name: '坦克引擎', rarity: 1, round: 1 }],
    counterMissed: [], rounds: undefined
  } as unknown as MatchRecord

  const { record, changed } = mergeCloudIntoLocal(local, cloud)
  assert.equal(changed, true)
  assert.equal(record.gameId, 401223313298)
  assert.equal(record.source, 'merged')
  assert.equal(record.result, 'win', '结果以云端为准')
  assert.equal(record.magicDamageDealt, 21000, '伤害分项由云端补上')
  assert.equal(record.selectedAugments.length, 1, '已选强化由云端补上')
  assert.equal(record.rounds.length, 1, '本地 rounds 必须保留')
  assert.deepEqual(record.counterMissed, local.counterMissed, '云端诊断为空时不能清掉本地结论')

  // 无新增信息时不触发写盘
  const again = mergeCloudIntoLocal(record, { ...cloud, selectedAugments: record.selectedAugments, damageDealt: undefined, physDamageDealt: undefined, magicDamageDealt: undefined, finalItemIds: [], finalItemNames: [] } as unknown as MatchRecord)
  assert.equal(again.changed, false)
})

test('P0-4: local damage evidence shrinks continuously instead of hard-gating at 12 games', () => {
  const { bundle } = loadRealBundle()
  const h = bundle.heroes['1']
  const annie = {
    rawChampionName: h.en,
    championName: h.n,
    level: 15,
    kills: 5,
    assists: 10,
    itemIds: [] as string[]
  }
  const base = heroMagicShare(bundle, '1') // 随包估算（安妮约 0.95）
  const readWith = (games: number) =>
    readEnemyDamage(bundle, [annie], { '1': { games, magicShare: 0.1 } })!

  const one = readWith(1)
  const eight = readWith(8)
  const thirty = readWith(30)

  // 1 局只有 ~1/9 权重：读数几乎等于估算，不会被单局噪声带跑
  assert.ok(one.magicShare > base - 0.12 && one.magicShare < base + 0.01, `1 局应贴近估算 ${base}，实际 ${one.magicShare}`)
  // 8 局约一半权重
  assert.ok(eight.magicShare < one.magicShare && eight.magicShare > thirty.magicShare)
  // 30 局几乎完全采信实测（0.1）
  assert.ok(thirty.magicShare < 0.35, `30 局应接近实测 0.1，实际 ${thirty.magicShare}`)

  // 只有 1 局时不能自称"本地实测"；达到门槛才允许
  assert.equal(one.source, 'partial_lcu_damage')
  assert.equal(one.measuredMinGames, 1)
  assert.equal(eight.source, 'lcu_damage')
  assert.equal(eight.measuredMinGames, 8)

  // 18 局/18 英雄的真实分布下，单英雄 1 局也已经开始体现（不再永久关闭）
  assert.equal(one.measuredCount, 1)
  assert.equal(one.sampleGames, 1)
})

test('P2-10: recommendation hit rate uses only rounds that actually had a pick', () => {
  const offer = (id: string, verdict: '首推' | '可选' | '避坑', isBest = false) => ({
    id, name: `卡${id}`, rarity: 1 as const, verdict, deltaWinRate: 0, isBest
  })
  const rounds = [
    { round: 1, offered: [offer('1353', '首推', true), offer('3118', '避坑')], pickedId: '1353', pickedName: '卡1353', altBestId: '1353' },
    { round: 2, offered: [offer('1353', '首推', true), offer('1020', '可选')], pickedId: null, pickedName: null },
    { round: 3, offered: [offer('1353', '首推', true), offer('1116', '避坑')], pickedId: '1116', pickedName: '卡1116', altBestId: '1116' },
    // 选了池外的卡（识别到但不在当轮推荐）→ 不进分母
    { round: 4, offered: [offer('2091', '可选'), offer('1028', '可选')], pickedId: '9999', pickedName: '池外' }
  ] as unknown as MatchRoundSnapshot[]

  const s = computeRecommendationStats(rounds)
  assert.equal(s.rounds, 4)
  assert.equal(s.roundsWithPick, 2, '只有第 1、3 轮真正做了选择')
  assert.equal(s.top1Hits, 1)
  assert.equal(s.top1Rate, 0.5)
  assert.equal(s.avoidPicked, 1, '踩了避坑要单独记账')
  assert.equal(s.optionalPicked, 0)
  assert.equal(s.coverage, 0.5)
  // 1353 在 1/2/3 轮都为首推 → 第 2、3 轮计入重复首推
  assert.equal(s.repeatedTop1, 2)
  // 影子对照：第 1 轮一致（都是 1353），第 3 轮不一致（主推 1353 / 影子 1116）
  assert.equal(s.shadowSamples, 2)
  assert.equal(s.shadowAgrees, 1)

  // 空数据：不能算出 0%，必须为 null（"没有样本"≠"命中率 0"）
  const empty = computeRecommendationStats(undefined)
  assert.equal(empty.rounds, 0)
  assert.equal(empty.top1Rate, null)
  assert.equal(empty.coverage, null)
})

test('P0-2: a single 2999 blip must not end the match; only N consecutive misses do', () => {
  // 抖动第 1 次：不算结束，且必须保持"仍在局内"，否则恢复后会被当成新局
  const blip1 = decideLiveTransition({ wasInKiwi: true, nowInKiwi: false, state: 'disconnected', missStreak: 1 })
  assert.equal(blip1.endMatch, false)
  assert.equal(blip1.startMatch, false)
  assert.equal(blip1.nextWasInKiwi, true)

  const blip2 = decideLiveTransition({
    wasInKiwi: true,
    nowInKiwi: false,
    state: 'disconnected',
    missStreak: LIVE_LOST_END_TICKS - 1
  })
  assert.equal(blip2.endMatch, false)
  assert.equal(blip2.nextWasInKiwi, true)

  // 连续 N 次没读到 KIWI → 认定结束
  const ended = decideLiveTransition({
    wasInKiwi: true,
    nowInKiwi: false,
    state: 'disconnected',
    missStreak: LIVE_LOST_END_TICKS
  })
  assert.equal(ended.endMatch, true)
  assert.equal(ended.nextWasInKiwi, false)

  // 客户端明确回答"不在 KIWI 了"（回大厅/换模式）→ 立即结束，不用等满 N 次
  const answered = decideLiveTransition({ wasInKiwi: true, nowInKiwi: false, state: 'not_kiwi', missStreak: 1 })
  assert.equal(answered.endMatch, true)

  // `player_unknown`（connected 仍为 true，但这一帧没匹配到本人）不是结束信号：
  // 早先用 connected 做判据，会把它当场当成"已回大厅"结算掉。
  const unknown1 = decideLiveTransition({
    wasInKiwi: true,
    nowInKiwi: false,
    state: 'player_unknown',
    missStreak: 1
  })
  assert.equal(unknown1.endMatch, false, 'player_unknown 单帧不能结算')
  assert.equal(unknown1.nextWasInKiwi, true)
  const unknownN = decideLiveTransition({
    wasInKiwi: true,
    nowInKiwi: false,
    state: 'player_unknown',
    missStreak: LIVE_LOST_END_TICKS
  })
  assert.equal(unknownN.endMatch, true, '持续无法匹配本人也要能收口，不能永久粘住')

  // 正常开新局 / 局内稳态
  const started = decideLiveTransition({ wasInKiwi: false, nowInKiwi: true, state: 'in_kiwi', missStreak: 0 })
  assert.equal(started.startMatch, true)
  assert.equal(started.endMatch, false)
  const steady = decideLiveTransition({ wasInKiwi: true, nowInKiwi: true, state: 'in_kiwi', missStreak: 0 })
  assert.equal(steady.startMatch, false)
  assert.equal(steady.endMatch, false)
  assert.equal(steady.nextWasInKiwi, true)
})

test('P0-3: flat scalar augment fields are read; candidate/pool fields are not', () => {
  const known = new Set(['1046', '1353', '3118'])
  // 扁平标量：以前会被 collectAugmentIds 静默丢掉
  assert.deepEqual(extractDetectedAugmentIds({ playerAugment1: 1046 }, known), ['1046'])
  assert.deepEqual(extractDetectedAugmentIds({ playerAugment1: '1046', playerAugment2: 9999 }, known), ['1046'])
  // 候选/池子字段是"可选"不是"已选"，必须排除
  assert.deepEqual(extractDetectedAugmentIds({ offeredAugments: [1046, 1353] }, known), [])
  assert.deepEqual(extractDetectedAugmentIds({ augmentOptions: [{ augmentId: 1046 }] }, known), [])
  // 已有的数组/对象形状不能被这次改动破坏
  assert.deepEqual(extractDetectedAugmentIds({ playerAugments: [1046, '1353'] }, known).sort(), ['1046', '1353'])
  // 嵌套层里的候选键同样要排除：顶层放行 `augments` 后，内层 `offered` 不能漏进来
  assert.deepEqual(extractDetectedAugmentIds({ augments: { active: [1046], offered: [1353] } }, known), ['1046'])
  assert.deepEqual(extractDetectedAugmentIds({ augments: { list: [1046], candidates: [1353] } }, known), ['1046'])
  // 嵌套统计值不能靠"撞号"混进来（强化 id 与伤害/金币数字空间重叠）
  assert.deepEqual(
    extractDetectedAugmentIds({ playerAugments: { augmentId: 1046, damage: 1353, gold: 3118 } }, known),
    ['1046']
  )
  // 数组元素多包一层仍能捞到
  assert.deepEqual(extractDetectedAugmentIds({ playerAugments: [{ augment: { id: 3118 } }] }, known), ['3118'])
})

test('P0-4: cloud merge backfills rounds[].pickedId so hit rate stops being blank', () => {
  const base = {
    id: 'm_9', gameId: 401223313299, source: 'live2999', startedAt: 1, endedAt: 2, durationSec: 900,
    patch: '16.23', heroId: '1', heroEn: 'Annie', heroName: '安妮', heroTitle: '黑暗之女',
    result: 'unknown', kills: 0, deaths: 0, assists: 0, level: 18, finalGold: 0,
    unspentHighGoldDeaths: 0, finalItemIds: [], finalItemNames: [], allies: [], enemies: [],
    selectedAugments: [], counterMissed: []
  }
  const offer = (id: string) => ({ id, name: '坦克引擎', rarity: 1, verdict: '首推', deltaWinRate: 0.01, isBest: true })
  // 两轮都首推 1353；玩家实际拿了 1353（第 1 轮，云端带 round=1）
  const twoRounds = [
    { round: 1, offered: [offer('1353')], pickedId: null, pickedName: null },
    { round: 2, offered: [offer('1353')], pickedId: null, pickedName: null }
  ]
  const local = { ...base, rounds: twoRounds } as unknown as MatchRecord
  const cloud = {
    ...base,
    result: 'win',
    selectedAugments: [{ id: '1353', name: '坦克引擎', rarity: 1, round: 1 }],
    rounds: undefined
  } as unknown as MatchRecord

  const { record, changed } = mergeCloudIntoLocal(local, cloud)
  assert.equal(changed, true, 'result 由 unknown 变 win 必须触发合并')
  const mergedRounds = record.rounds ?? []
  assert.equal(mergedRounds[0].pickedId, '1353', '按 round 号精确回填')
  assert.equal(mergedRounds[1].pickedId, null, '同一张卡不能占两轮')
  assert.equal(computeRecommendationStats(mergedRounds).roundsWithPick, 1)

  // 已有 pickedId 不被云端推断覆盖（本地直读是更强证据）
  const withPick = {
    ...base,
    rounds: [{ round: 1, offered: [offer('1353')], pickedId: '3118', pickedName: '卡3118' }, twoRounds[1]]
  } as unknown as MatchRecord
  const kept = mergeCloudIntoLocal(withPick, cloud)
  assert.equal((kept.record.rounds ?? [])[0].pickedId, '3118')

  // 已有 pickedId 必须同时占住 claimed：否则 Pass 2 会把同一张卡再填到别的空轮
  const cloudNoRound = {
    ...base,
    result: 'win',
    selectedAugments: [{ id: '1353', name: '坦克引擎', rarity: 1 }],
    rounds: undefined
  } as unknown as MatchRecord
  const alreadyPicked = {
    ...base,
    rounds: [
      { round: 1, offered: [offer('1353')], pickedId: '1353', pickedName: '坦克引擎' },
      { round: 2, offered: [offer('1353')], pickedId: null, pickedName: null }
    ]
  } as unknown as MatchRecord
  const dup = mergeCloudIntoLocal(alreadyPicked, cloudNoRound)
  assert.equal((dup.record.rounds ?? [])[0].pickedId, '1353')
  assert.equal((dup.record.rounds ?? [])[1].pickedId, null, '同一张卡不能因为本轮已填就被再填一次')
})

test('P1: fighter counts as frontline for both comp summary and bench hard gate', () => {
  const { bundle } = loadRealBundle()
  // 达瑞斯(122)、贾克斯(24) 都是 Fighter：前排口径（Tank+Fighter）应为 2 人。
  // 旧实现只数 Tank → 2 个战士时仍判定"缺前排"，把候补席法师/射手/刺客全部沉底，
  // 而文案同时说"物法与前排结构均衡"，两套口径互相打架。
  const session = parseChampSelectSession({
    localPlayerCellId: 0,
    rerollsRemaining: 0,
    myTeam: [
      { cellId: 0, championId: 122, spell1Id: 4, spell2Id: 14 },
      { cellId: 1, championId: 24, spell1Id: 4, spell2Id: 21 },
      { cellId: 2, championId: 99, spell1Id: 4, spell2Id: 7 }
    ],
    benchChampions: [{ championId: 103 }]
  })
  assert.ok(session !== null)
  const advice = buildChampSelectAdvice(bundle, session, '海克斯大乱斗')

  assert.equal(advice.teamAnalysis.frontCount, 2, '两名战士必须计为两名前排')
  assert.ok(
    !advice.teamAnalysis.warnings.some((w) => w.includes('缺前排')),
    `已有两名前排却仍报缺前排：${JSON.stringify(advice.teamAnalysis.warnings)}`
  )
  const ahri = advice.benchRanked.find((b) => b.id === '103')
  assert.ok(ahri, '安妮/阿狸候选应出现在候补席')
  assert.notEqual(ahri!.hardGate, true, '队伍已有两名前排时不能再按"缺前排"沉底法师')
})

test('P1: post-match counter diagnosis drops attack-speed items from physical threat, matching in-game', () => {
  const { bundle } = loadRealBundle()
  // 三个法师人手纳什之牙（带 `as`）：局内 buildAdvisor 已明确不看 `as`，
  // 赛后复盘不能还用旧口径报"敌方 3 名物理威胁"。
  const mageEnemy = (heroId: string): MatchPlayerDigest => ({
    heroId,
    en: '',
    name: '',
    kills: 0,
    deaths: 0,
    assists: 0,
    itemIds: ['3115']
  })
  const missed = diagnoseMatchCounters(bundle, '103', ['3157'], [mageEnemy('1'), mageEnemy('90'), mageEnemy('103')])
  assert.ok(
    !missed.some((m) => m.includes('物理威胁')),
    `法系阵容被误判成物理威胁：${JSON.stringify(missed)}`
  )
})

test('P1: missing item_rules degrades to a non-empty generic fallback instead of an empty list', () => {
  const { bundle } = loadRealBundle()
  const stripped = structuredClone(bundle) as BundleData
  delete (stripped as { item_rules?: unknown }).item_rules
  // 规则表缺失时 school 是空对象，旧实现 `s !== wantSchool && s !== 'neutral'` 恒真 →
  // 通用兜底恒为空（"降级"实际等于"没有任何建议"）。
  const targets = pickFallbackTargets(stripped, '103', 'ap', ['Mage'], new Set<string>(), false, new Set<string>())
  assert.ok(targets.length > 0, '缺规则表时通用兜底不能是空列表')
})

test('P1: advice metrics count one show per shop session, not one per poll tick', () => {
  const { bundle } = loadRealBundle()
  const before = getAdvisorMetrics()
  const base = {
    currentGold: 3000,
    isDead: true,
    respawnTimer: 12,
    gameTime: 900,
    ownedItemIds: [] as string[],
    enemies: [],
    trigger: 'dead' as const
  }
  // 同一会话内每秒一次轮询：只应计 1 次展示
  buildShopAdvice(bundle, '103', { ...base, recommendationSessionId: '103:901' })
  buildShopAdvice(bundle, '103', { ...base, recommendationSessionId: '103:901' })
  buildShopAdvice(bundle, '103', { ...base, recommendationSessionId: '103:901' })
  assert.equal(getAdvisorMetrics().adviceShown - before.adviceShown, 1)
  // 新会话再 +1
  buildShopAdvice(bundle, '103', { ...base, recommendationSessionId: '103:902' })
  assert.equal(getAdvisorMetrics().adviceShown - before.adviceShown, 2)
  // 没有会话 id = 买装条没显示，不计入自证指标
  buildShopAdvice(bundle, '103', { ...base, recommendationSessionId: undefined })
  assert.equal(getAdvisorMetrics().adviceShown - before.adviceShown, 2)
  // 模拟推荐同样不计入
  buildShopAdvice(bundle, '103', { ...base, isSimulation: true, recommendationSessionId: '103:903' })
  assert.equal(getAdvisorMetrics().adviceShown - before.adviceShown, 2)
})

test('Updater logic: semver/patch ordering, safe filenames/URLs, and compatibility guard', () => {
  assert.equal(compareSemver('v0.2.0', '0.1.9'), 1)
  assert.equal(compareSemver('0.1.0', '0.1.0'), 0)
  assert.equal(compareSemver('0.1.0', '0.2.0-beta.1'), -1)

  assert.equal(comparePatch('16.24', '16.23'), 1)
  assert.equal(comparePatch('16.23', '16.9'), 1)
  assert.equal(comparePatch('16.22', '16.23'), -1)

  assert.equal(isSafeManifestFilename('bundle_16.24.json'), true)
  assert.equal(isSafeManifestFilename('../evil.json'), false)
  assert.equal(isSafeManifestFilename('sub/file.json'), false)
  assert.equal(isSafeManifestFilename(''), false)

  assert.equal(isAllowedUpdateUrl('https://github.com/a/b/releases/download/data-latest/manifest.json'), true)
  assert.equal(isAllowedUpdateUrl('http://127.0.0.1:8080/manifest.json'), true)
  assert.equal(isAllowedUpdateUrl('http://localhost:3000/manifest.json'), true)
  assert.equal(isAllowedUpdateUrl('http://example.com/manifest.json'), false)
  assert.equal(isAllowedUpdateUrl('file:///C:/manifest.json'), false)

  assert.equal(isAllowedDownloadUrl('https://github.com/a/b/releases/latest'), true)
  assert.equal(isAllowedDownloadUrl('http://127.0.0.1:8080/app.zip'), false)

  const shaA = 'a'.repeat(64)
  const shaB = 'b'.repeat(64)
  const shaC = 'c'.repeat(64)
  const baseManifest = {
    schema_version: 1,
    min_client_version: '0.1.0',
    latest_client_version: '0.1.0',
    default_patch: '16.23',
    aliases: { file: 'aliases.json', sha256: shaB, bytes: 10 },
    patches: { '16.23': { bundle: 'bundle_16.23.json', sha256: shaA, bytes: 20 } }
  }

  // 同版且哈希相同 → 不更新
  const same = evaluateUpdatePlan({
    currentClientVersion: '0.1.0',
    currentBundlePatch: '16.23',
    currentBundleSha256: shaA,
    currentAliasesSha256: shaB,
    currentRulesSha256: null,
    remoteManifest: baseManifest
  })
  assert.equal(same.dataUpdateAvailable, false)
  assert.equal(same.clientUpdateAvailable, false)

  // 同版但哈希变了（热修别名/统计）→ 仍更新
  const hotfix = evaluateUpdatePlan({
    currentClientVersion: '0.1.0',
    currentBundlePatch: '16.23',
    currentBundleSha256: shaA,
    currentAliasesSha256: shaB,
    currentRulesSha256: null,
    remoteManifest: { ...baseManifest, aliases: { file: 'aliases.json', sha256: shaC, bytes: 10 } }
  })
  assert.equal(hotfix.dataUpdateAvailable, true)

  // 防降级：远端 patch 更老 → 不回退覆盖
  const older = evaluateUpdatePlan({
    currentClientVersion: '0.1.0',
    currentBundlePatch: '16.24',
    currentBundleSha256: shaA,
    currentAliasesSha256: shaB,
    currentRulesSha256: null,
    remoteManifest: baseManifest
  })
  assert.equal(older.dataUpdateAvailable, false)

  // 远端 min_client_version 高于当前客户端 → 拦下数据包并报需升级客户端
  const blocked = evaluateUpdatePlan({
    currentClientVersion: '0.1.0',
    currentBundlePatch: '16.23',
    currentBundleSha256: shaA,
    currentAliasesSha256: shaB,
    currentRulesSha256: null,
    remoteManifest: {
      ...baseManifest,
      min_client_version: '0.2.0',
      latest_client_version: '0.2.0',
      default_patch: '16.24',
      patches: { '16.24': { bundle: 'bundle_16.24.json', sha256: shaC, bytes: 30 } }
    }
  })
  assert.equal(blocked.clientIncompatible, true)
  assert.equal(blocked.clientUpdateAvailable, true)
  assert.equal(blocked.dataBlockedByClientVersion, true)
  assert.equal(blocked.dataUpdateAvailable, false)
})

test('Updater integration: atomic hot-update via local HTTP, SHA tamper guard, and min_client_version guard', async () => {
  const { bundle } = loadRealBundle()
  const sha = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex')

  // 构造一份 Patch 16.24 测试包
  const bundle1624 = { ...bundle, patch: '16.24', generated_at: '2026-12-10T00:00:00Z' }
  const bundleBuf = Buffer.from(JSON.stringify(bundle1624), 'utf-8')
  const aliasesBuf = Buffer.from(JSON.stringify({ 测试别名: '1046' }), 'utf-8')
  const rulesBuf = Buffer.from(
    JSON.stringify({
      schema_version: 1,
      rules_version: '16.24.1',
      patch: '16.24',
      generated_at: '2026-12-10T00:00:00Z',
      id_alias: {},
      non_purchasable: [],
      school: {},
      pure_defense: [],
      support_only: [],
      archetype_block: {},
      grants: {}
    }),
    'utf-8'
  )

  const routes = new Map<string, Buffer>()
  let serverManifest: Record<string, unknown> = {
    schema_version: 1,
    min_client_version: '0.1.0',
    latest_client_version: '0.2.0',
    client_download_url: 'https://github.com/example/hex-aram-helper/releases/tag/v0.2.0',
    data_cutoff: '2026-12-10',
    default_patch: '16.24',
    aliases: { file: 'aliases.json', sha256: sha(aliasesBuf), bytes: aliasesBuf.length },
    item_rules: {
      file: 'item_rules.json',
      sha256: sha(rulesBuf),
      bytes: rulesBuf.length,
      rules_version: '16.24.1',
      patch: '16.24'
    },
    patches: {
      '16.24': { bundle: 'bundle_16.24.json', sha256: sha(bundleBuf), bytes: bundleBuf.length }
    }
  }
  routes.set('/bundle_16.24.json', bundleBuf)
  routes.set('/aliases.json', aliasesBuf)
  routes.set('/item_rules.json', rulesBuf)

  const server = http.createServer((req, res) => {
    const reqPath = (req.url ?? '/').split('?')[0]
    if (reqPath === '/manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(serverManifest))
      return
    }
    const payload = routes.get(reqPath)
    if (!payload) {
      res.writeHead(404)
      res.end('Not found')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(payload)
  })

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
  const addr = server.address() as { port: number }
  const baseUrl = `http://127.0.0.1:${addr.port}/manifest.json`
  const cacheDir = mkdtempSync(join(tmpdir(), 'hex-updater-test-'))

  try {
    // 0. 未配置 URL 与非安全协议校验
    const notCfg = await checkAndApplyUpdates({
      manifestUrl: '',
      cacheDir,
      currentClientVersion: '0.1.0',
      currentBundlePatch: '16.23',
      currentBundleSha256: '0'.repeat(64),
      currentAliasesSha256: '0'.repeat(64),
      currentRulesSha256: null
    })
    assert.equal(notCfg.ok, false)
    assert.equal(notCfg.status, 'not_configured')

    const badProto = await checkAndApplyUpdates({
      manifestUrl: 'http://example.com/manifest.json',
      cacheDir,
      currentClientVersion: '0.1.0',
      currentBundlePatch: '16.23',
      currentBundleSha256: '0'.repeat(64),
      currentAliasesSha256: '0'.repeat(64),
      currentRulesSha256: null
    })
    assert.equal(badProto.ok, false)
    assert.equal(badProto.status, 'error')

    // 1. 正常热更新 16.23 -> 16.24（同时探测到客户端 v0.2.0）
    const okRes = await checkAndApplyUpdates({
      manifestUrl: baseUrl,
      cacheDir,
      currentClientVersion: '0.1.0',
      currentBundlePatch: '16.23',
      currentBundleSha256: '1'.repeat(64),
      currentAliasesSha256: '2'.repeat(64),
      currentRulesSha256: null
    })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.status, 'data_updated')
    assert.equal(okRes.dataUpdated, true)
    assert.equal(okRes.rulesUpdated, true)
    assert.equal(okRes.clientUpdateAvailable, true)
    assert.equal(okRes.clientDownloadUrl, 'https://github.com/example/hex-aram-helper/releases/tag/v0.2.0')
    assert.equal(existsSync(join(cacheDir, 'bundle_16.24.json')), true)
    assert.equal(existsSync(join(cacheDir, 'aliases.json')), true)
    assert.equal(existsSync(join(cacheDir, 'item_rules.json')), true)
    assert.equal(existsSync(join(cacheDir, 'manifest.json')), true)
    assert.equal(readdirSync(cacheDir).some((f) => f.endsWith('.tmp')), false, '不能残留 .tmp 临时文件')

    // 2. SHA-256 被篡改时必须中止写入，且原有 16.24 缓存完好无损
    routes.set('/bundle_16.24.json', Buffer.from('{"corrupted":true}', 'utf-8'))
    const tamperRes = await checkAndApplyUpdates({
      manifestUrl: baseUrl,
      cacheDir,
      currentClientVersion: '0.1.0',
      currentBundlePatch: '16.23',
      currentBundleSha256: '1'.repeat(64),
      currentAliasesSha256: '2'.repeat(64),
      currentRulesSha256: null
    })
    assert.equal(tamperRes.ok, false)
    assert.equal(tamperRes.status, 'error')
    assert.equal(tamperRes.dataUpdated, false)
    assert.equal(sha(readFileSync(join(cacheDir, 'bundle_16.24.json'))), sha(bundleBuf), '篡改失败不得破坏已有缓存')

    // 3. 远端 min_client_version 高于当前客户端 → 拦下数据更新，提示升级客户端
    routes.set('/bundle_16.24.json', bundleBuf)
    serverManifest = { ...serverManifest, min_client_version: '0.2.0', latest_client_version: '0.2.0' }
    const reqClientRes = await checkAndApplyUpdates({
      manifestUrl: baseUrl,
      cacheDir,
      currentClientVersion: '0.1.0',
      currentBundlePatch: '16.23',
      currentBundleSha256: '1'.repeat(64),
      currentAliasesSha256: '2'.repeat(64),
      currentRulesSha256: null
    })
    assert.equal(reqClientRes.ok, true)
    assert.equal(reqClientRes.status, 'client_required')
    assert.equal(reqClientRes.dataUpdated, false)
    assert.equal(reqClientRes.dataBlockedByClientVersion, true)
    assert.equal(reqClientRes.clientUpdateAvailable, true)
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    rmSync(cacheDir, { recursive: true, force: true })
  }
})

test('数据新鲜度：必须按数据截止时间算，而不是产物构建时间（16.23 实测差 6.9 天）', () => {
  // 钉死"现在"，否则这条用例会随日期自己漂红
  const now = Date.parse('2026-12-10T16:40:00+08:00')

  // 16.23 这份包同时具备两个时间戳，它们是矛盾的：
  //   generated_at 2026-12-07 = 源缓存下载时刻（CI 每次空缓存重下 → 恒为当天）
  //   meta.snapshot_at 2026-12-01 = 这批统计真正打到哪天为止
  const byBuildStamp = describeDataAge('2026-12-07T15:36:18Z', '16.23', now)
  const byDataCutoff = describeDataAge('2026-12-01T18:00:00+08:00', '16.23', now)
  assert.equal(byBuildStamp?.days, 2, '构建戳会把 9 天前的数据说成 2 天前')
  assert.equal(byBuildStamp?.tone, '', '……于是 7 天金色档根本不会亮（这就是那个 bug）')
  assert.equal(byDataCutoff?.days, 8)
  assert.equal(byDataCutoff?.tone, 'gold')
  assert.equal(byDataCutoff?.dot, 'warn')
  assert.equal(byDataCutoff?.text, '数据 8 天前（16.23）')

  // 分档边界：6 天不提示、7 天转金、13 天仍金、14 天转红
  const six = describeDataAge('2026-12-04T16:40:00+08:00', '16.23', now)
  assert.equal(six?.days, 6)
  assert.equal(six?.tone, '', '6 天属于正常节奏，不提示')
  assert.equal(describeDataAge('2026-12-03T16:40:00+08:00', '16.23', now)?.tone, 'gold', '满 7 天转金')
  assert.equal(describeDataAge('2026-11-27T16:40:00+08:00', '16.23', now)?.tone, 'gold', '13 天仍是金')
  assert.equal(describeDataAge('2026-11-26T16:40:00+08:00', '16.23', now)?.tone, 'red', '满 14 天转红')

  // 脏输入与时钟回拨：不显示，别瞎报
  assert.equal(describeDataAge('', '16.23', now), null)
  assert.equal(describeDataAge(undefined, '16.23', now), null)
  assert.equal(describeDataAge('not-a-date', '16.23', now), null)
  assert.equal(describeDataAge('2026-12-20T00:00:00+08:00', '16.23', now), null, '未来时间不告警')
})

test('数据截止取值优先级：bundle 完整 ISO > manifest 日期 > generated_at 兜底', () => {
  assert.equal(
    pickDataCutoff('2026-12-01T18:00:00+08:00', '2026-11-30', '2026-12-07T15:36:18Z'),
    '2026-12-01T18:00:00+08:00',
    'bundle 里的 ISO 最准，优先它'
  )
  assert.equal(
    pickDataCutoff(undefined, '2026-11-30', '2026-12-07T15:36:18Z'),
    '2026-11-30',
    '旧包没有 bundle.data_cutoff，退到 manifest'
  )
  assert.equal(
    pickDataCutoff(null, null, '2026-12-07T15:36:18Z'),
    '2026-12-07',
    '两者都缺才退到构建戳（截成日期）'
  )
  assert.equal(pickDataCutoff(undefined, undefined, undefined), undefined, '全缺则整条不显示')
})

test('随包快照契约：bundle 必须自带 data_cutoff，且早于构建时刻', () => {
  const { bundle, manifest } = loadRealBundle()
  const cutoff = bundle.data_cutoff
  assert.ok(cutoff, 'bundle 必须携带 data_cutoff，否则客户端只能拿构建戳算年龄（旧 bug）')
  const t = Date.parse(cutoff)
  assert.ok(Number.isFinite(t), `data_cutoff 必须是可解析的 ISO，实际 ${cutoff}`)
  assert.ok(
    t <= Date.parse(bundle.generated_at),
    `数据截止(${cutoff}) 不该晚于构建时刻(${bundle.generated_at})`
  )
  // manifest 保留日期形态给设置页用，两者必须同源
  if (manifest.data_cutoff) {
    assert.equal(manifest.data_cutoff, cutoff.slice(0, 10), 'manifest 的日期必须与 bundle 的 ISO 同源')
  }
})

// ---------------------------------------------------------------------------
// 强化互斥（augment_conflicts）：伤害类型转换 / 硬禁 / 沉底
// ---------------------------------------------------------------------------

/** 只含 Marksman 标签的英雄 → inferHeroArchetype 必然判为 ad，不受样本影响 */
const PURE_MARKSMAN = '119'
/** 只含 Mage 标签的英雄 → 必然判为 ap */
const PURE_MAGE = '1'

function withCoreBuild(
  bundle: BundleData,
  heroId: string,
  ids: string[],
  extra?: Partial<Record<'hero_items' | 'item_rules', unknown>>
): BundleData {
  return {
    ...bundle,
    core_builds: { ...bundle.core_builds, [heroId]: [[ids, 50000, 27500, 500]] },
    // 清空样本，让 sample 门走 skipped，避免"低于 300 局"掩盖真正要测的门
    hero_items: { ...bundle.hero_items, [heroId]: [] },
    ...extra
  } as unknown as BundleData
}

test('augment_conflicts 规则自洽：归零名单只收对应穿透装，两侧互不重叠', () => {
  const { bundle } = loadRealBundle()
  const table = bundle.item_rules?.augment_conflicts
  assert.ok(table, 'item_rules 应包含 augment_conflicts')
  assert.equal(table!['1205'].damage_type, 'magic', '1205 是「物理转魔法」')
  assert.equal(table!['1206'].damage_type, 'phys', '1206 是「魔法转物理」')

  // damage_type=magic 表示伤害已变成魔法 → 归零的是物穿；反之归零法穿。
  // 这条对应关系写反过（把 1205 的 block 当成了法穿装），所以在这里钉死。
  for (const [aid, deadTag] of [
    ['1205', 'arpen'],
    ['1206', 'mpen']
  ] as const) {
    const rule = table![aid]
    const ids = [...(rule.block ?? []), ...(rule.demote ?? [])]
    assert.ok(ids.length > 0, `${aid} 不该是空规则`)
    for (const iid of ids) {
      assert.ok(bundle.items[iid], `${aid} 引用了不存在的装备 ${iid}`)
      assert.ok(
        bundle.items[iid].t.includes(deadTag),
        `${aid} 把 ${bundle.items[iid].n} 列为归零，但它不含 ${deadTag}，禁它没有依据`
      )
      assert.ok(bundle.items[iid].g >= 2000, `${aid} 只该收成装，${iid} 价格只有 ${bundle.items[iid].g}`)
    }
  }
  const b1 = new Set(table!['1205'].block ?? [])
  const b2 = new Set(table!['1206'].block ?? [])
  assert.equal([...b1].filter((i) => b2.has(i)).length, 0, '同一件装不能被两条反向强化同时硬禁')
  // block 与 demote 不能重叠：一件装要么归零，要么只是沉底
  for (const aid of ['1205', '1206']) {
    const block = new Set(table![aid].block ?? [])
    assert.equal([...(table![aid].demote ?? [])].filter((i) => block.has(i)).length, 0, `${aid} 的 block 与 demote 重叠`)
  }
})

test('硬禁走 augment 门且不可被本方证据推翻；敌人穿透告警改推转换后的方向', () => {
  const { bundle } = loadRealBundle()
  const patched = withCoreBuild(bundle, PURE_MARKSMAN, ['3036', '3031'])
  const rule = bundle.item_rules!.augment_conflicts!['1205']

  const before = pickCoreBuild(patched, PURE_MARKSMAN, [])
  assert.ok(before.coreEntries[0].strictOk, '不选强化时，物穿装对射手应照常通过')
  assert.equal(
    before.coreEntries[0].gateList.some((g) => g.id === 'augment'),
    false,
    '没有强化时不该出现 augment 门'
  )

  const after = pickCoreBuild(patched, PURE_MARKSMAN, [], ['1205'])
  const entry = after.coreEntries[0]
  assert.equal(entry.strictOk, false, '选了「物理转魔法」后，物穿套装必须被拦下')
  assert.equal(entry.overridden, false, '机制性归零不给证据翻案口子')
  const augGate = entry.gateList.find((g) => g.id === 'augment')
  assert.ok(augGate, '必须留下 augment 门，否则浮窗讲不清为什么被拦')
  assert.equal(augGate!.status, 'failed')
  assert.ok(augGate!.reason.includes('物理转魔法'), `文案要点名强化，实际：${augGate!.reason}`)
  // 3036 在 block 名单里，3031（无尽）不在 → 后者不该被判失败
  assert.equal(entry.gateList.filter((g) => g.id === 'augment' && g.status === 'failed').length, 1)
  assert.ok(rule.block!.includes('3036') && !rule.block!.includes('3031'))

  // 推荐路径同样不能把这件装推出来
  resetRecommendationFatigue()
  const advice = buildShopAdvice(patched, PURE_MARKSMAN, {
    currentGold: 4000,
    isDead: true,
    respawnTimer: 15,
    gameTime: 900,
    ownedItemIds: [],
    enemies: [],
    selectedAugmentIds: ['1205'],
    trigger: 'dead'
  })
  assert.ok(advice)
  for (const plan of advice!.coreTargets) {
    assert.equal(rule.block!.includes(plan.id), false, `被硬禁的 ${plan.name} 不该出现在推荐里`)
  }
})

test('伤害类型转换会放行对应穿透装：射手选「物理转魔法」后法穿装从定位不符变为按强化放行', () => {
  const { bundle } = loadRealBundle()
  const patched = withCoreBuild(bundle, PURE_MARKSMAN, ['3135'])

  const before = pickCoreBuild(patched, PURE_MARKSMAN, [])
  const schoolBefore = before.coreEntries[0].gateList.find((g) => g.id === 'school')
  assert.equal(schoolBefore?.status, 'failed', '原本法穿装对射手是"定位不符"')

  const after = pickCoreBuild(patched, PURE_MARKSMAN, [], ['1205'])
  const schoolAfter = after.coreEntries[0].gateList.find((g) => g.id === 'school')
  assert.equal(
    schoolAfter?.status,
    'overridden',
    '转魔法后法穿仍然生效，必须降级放行而不是继续判"定位不符"——这正是"选了转魔法却永远不推法系装"的成因'
  )
  assert.ok(schoolAfter!.reason.includes('物理转魔法'))
  assert.equal(after.coreEntries[0].strictOk, true, '放行后该套应整体通过')

  // 反向：法师选「魔法转物理」，物穿装同样应被放行
  const mage = withCoreBuild(bundle, PURE_MAGE, ['3036'])
  assert.equal(
    pickCoreBuild(mage, PURE_MAGE, []).coreEntries[0].gateList.find((g) => g.id === 'school')?.status,
    'failed'
  )
  assert.equal(
    pickCoreBuild(mage, PURE_MAGE, [], ['1206']).coreEntries[0].gateList.find((g) => g.id === 'school')?.status,
    'overridden'
  )
})

test('同时选到互为反向的两条转类型强化时整组规则作废，不能把两侧穿透一起禁掉', () => {
  const { bundle } = loadRealBundle()
  const physDead = withCoreBuild(bundle, PURE_MARKSMAN, ['3036']) // 物穿装
  const magicDead = withCoreBuild(bundle, PURE_MARKSMAN, ['3135']) // 法穿装

  const both = ['1205', '1206']
  // 若两条规则的 block 被合并，物穿与法穿会同时被判失败（比不处理更糟）
  for (const patched of [physDead, magicDead]) {
    const entry = pickCoreBuild(patched, PURE_MARKSMAN, [], both).coreEntries[0]
    assert.equal(
      entry.gateList.some((g) => g.id === 'augment' && g.status === 'failed'),
      false,
      '方向互相抵消时不该再按任一侧硬禁'
    )
  }
})

test('沉底只影响排序：命中 demote 的装备不挂 failed，但会让位给没被削弱的整套', () => {
  const { bundle } = loadRealBundle()
  const rule = bundle.item_rules!.augment_conflicts!['1205']
  const demotedId = rule.demote![0] // 3071 黑色切割者：物穿归零但生命/技能急速仍在
  const cleanId = '3031' // 无尽之刃：不在名单里

  const patched = withCoreBuild(bundle, PURE_MARKSMAN, [demotedId])
  const entry = pickCoreBuild(patched, PURE_MARKSMAN, [], ['1205']).coreEntries[0]
  assert.equal(entry.demoted, true, '该套应被标记为沉底')
  assert.equal(
    entry.gateList.some((g) => g.id === 'augment'),
    false,
    'demote 不该生成 failed 门——它是排序问题，不是可用性问题'
  )
  assert.equal(entry.strictOk, true, '沉底的装备仍然可用')

  // 两套都合规时，没被沉底的先选
  const both = {
    ...bundle,
    core_builds: {
      ...bundle.core_builds,
      [PURE_MARKSMAN]: [
        [[cleanId], 40000, 22600, 600], // 56.5%，更干净
        [[demotedId], 60000, 33900, 500] // 同胜率，但含沉底装
      ]
    },
    hero_items: { ...bundle.hero_items, [PURE_MARKSMAN]: [] }
  } as unknown as BundleData
  const pick = pickCoreBuild(both, PURE_MARKSMAN, [], ['1205'])
  assert.equal(pick.chosenEntry?.ids[0], cleanId, '同为合规套时，沉底那套应让位')
})

test('不跟转：转魔法只换穿透，攻击力/暴击装照常放行，纯法强装仍判定位不符', () => {
  const { bundle } = loadRealBundle()
  // 机制前提（已与产品确认）：「物理转魔法」换的是伤害类型，不是数值来源。
  // 所以攻击力与暴击仍然有效，只有护甲穿透归零；也不能整体翻成法系流派。
  // 这条断言存在的意义是防止以后有人看到"选了转魔法推荐却没变"就当 bug 改成整体翻转。
  const crit = withCoreBuild(bundle, PURE_MARKSMAN, ['3031', '3095']) // 无尽 + 岚切，均无 arpen
  const critEntry = pickCoreBuild(crit, PURE_MARKSMAN, [], ['1205']).coreEntries[0]
  assert.equal(critEntry.strictOk, true, '不含穿透的暴击装不该被转魔法连带禁掉')
  assert.equal(
    critEntry.gateList.some((g) => g.id === 'augment'),
    false,
    '它们不在归零名单里，不该挂 augment 门'
  )
  assert.equal(
    critEntry.gateList.find((g) => g.id === 'school')?.status,
    'passed',
    '流派仍是物理位，不能整体翻转'
  )

  // 反向锁：纯法强装（无 mpen）不会因为"伤害转魔法"就变成适配装
  const pureAp = withCoreBuild(bundle, PURE_MARKSMAN, ['3089']) // 灭世者的死亡之帽
  const apEntry = pickCoreBuild(pureAp, PURE_MARKSMAN, [], ['1205']).coreEntries[0]
  assert.equal(
    apEntry.gateList.find((g) => g.id === 'school')?.status,
    'failed',
    '不跟转：只有带法穿的装被放行，纯法强装仍与物理位不符'
  )
})

// ---------------------------------------------------------------------------
// P0 流派对比卡（只读展示）：口径、平票兜底、单边、排序
// ---------------------------------------------------------------------------

/** 用真包做底，只替换某英雄的三件套与总场次 */
function withArchetypeBuilds(
  heroId: string,
  builds: BundleData['core_builds'][string],
  heroTotals?: { g: number; w: number }
): BundleData {
  const { bundle } = loadRealBundle()
  const hero = bundle.heroes[heroId]
  return {
    ...bundle,
    heroes: {
      ...bundle.heroes,
      [heroId]: heroTotals ? { ...hero, g: heroTotals.g, w: heroTotals.w } : hero
    },
    core_builds: { ...bundle.core_builds, [heroId]: builds },
    hero_items: { ...bundle.hero_items, [heroId]: [] }
  } as unknown as BundleData
}

test('流派对比卡：只用成套路线口径，一条路线都不许被丢掉', () => {
  const { bundle } = loadRealBundle()
  const options = deriveArchetypeOptions(bundle, '22') // 艾希
  assert.equal(options.length, 2, '艾希有物理/法系两条路线，只该出两张卡')

  // 口径自洽：卡上的场次加起来必须等于这三套的全部样本
  const totalGames = (bundle.core_builds['22'] ?? []).reduce((s, e) => s + e[1], 0)
  assert.equal(
    options.reduce((s, o) => s + o.games, 0),
    totalGames,
    '少了任何一套，该侧的场次与胜率就都是错的（第三套「残疫+帝国指令+公理圆弧」曾因平票被整条丢弃）'
  )

  const baseline = bundle.heroes['22'].w / bundle.heroes['22'].g
  for (const o of options) {
    assert.equal(o.wins / o.games, o.winRate)
    assert.ok(o.games > 0)
    assert.equal(o.representative.ids.length, 3, `${o.label} 的代表装应是三件成装`)
    assert.equal(o.representative.names.length, 3)
    assert.deepEqual(
      o.representative.names,
      o.representative.ids.map((id) => bundle.items[id].n),
      '代表装名字必须与 id 对得上，前端只拿 id 画不出图标'
    )
    assert.ok(o.deltaVsHero !== undefined, '与英雄总体胜率之差是这张卡的读数重点，不能缺')
    assert.ok(Math.abs(o.deltaVsHero! - (o.winRate - baseline)) < 1e-9)
    // 代表装取该侧局数最多的那套
    assert.equal(o.representative.ids, [...o.builds].sort((a, b) => b.games - a.games)[0].ids)
  }

  // 排序按 Wilson 下界：物理侧场次少但胜率高，必须排在前
  assert.equal(options[0].key, 'ad', `物理侧胜率更高应排前，实际 ${options.map((o) => o.label).join('/')}`)
  assert.ok(options[0].winRate > options[1].winRate)
  assert.ok(options[0].wilsonLower > options[1].wilsonLower)
})

test('流派对比卡：平票路线靠伤害标签兜底，不能整条丢掉', () => {
  // 艾希第三套：残疫(ap) + 帝国指令(support) + 公理圆弧(ad)，school 三票各一
  const bundle = withArchetypeBuilds('22', [[['3118', '4005', '6696'], 22069, 9302, 0]])
  const options = deriveArchetypeOptions(bundle, '22')
  assert.equal(options.length, 1, '平票时若判不出流派，这套的 22069 局会被静默丢掉')
  assert.equal(options[0].key, 'ap', '两件法系 + 一件物穿，应按伤害标签判回法系')
  assert.equal(options[0].games, 22069)
})

test('流派对比卡：只有一边数据时只出一张卡；顺序看 Wilson 下界并标注小样本', () => {
  const two = withArchetypeBuilds('22', [
    [['3032', '3085', '3031'], 40000, 20800, 0], // 物理 52%
    [['3118', '4005', '4628'], 300, 165, 0] // 法系 55%，300 局
  ])
  const options = deriveArchetypeOptions(two, '22')
  assert.equal(options.length, 2)
  // 点估计是法系更高（55% > 52%），但 300 局的下界（约 0.493）压不住 4 万局（约 0.515）
  assert.ok(options[1].winRate > options[0].winRate, '前置条件：点估计确实是法系更高')
  assert.equal(options[0].key, 'ad', '排序依据是 Wilson 下界，不是点估计')
  assert.equal(options[0].lowSample, false)
  assert.equal(options[1].lowSample, true, '300 局必须标小样本，但照常显示')

  const one = withArchetypeBuilds('22', [[['3032', '3085', '3031'], 5000, 2600, 0]])
  const single = deriveArchetypeOptions(one, '22')
  assert.equal(single.length, 1, '只有一边数据就只显示一条，不要补空卡凑"对比"')
})

test('流派对比卡：规则表缺失时返回空，规则挂上后必须能算（空结果不能被缓存）', () => {
  const { bundle } = loadRealBundle()
  const scratch = { ...bundle, item_rules: undefined } as unknown as BundleData
  assert.deepEqual(deriveArchetypeOptions(scratch, '22'), [], '没有规则表就无法判定流派')
  // bundleLoader 是加载完 bundle 再挂 item_rules 的：若把"此刻没有规则"缓存下来，挂上也不会重算
  scratch.item_rules = bundle.item_rules
  assert.ok(deriveArchetypeOptions(scratch, '22').length > 0, '规则表后挂上必须重算，不能被缓存成空')
})
