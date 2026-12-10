# 跨电脑 Antigravity 开发交接文档（`hex-aram-helper`）

> 用途：在另一台 Windows 电脑解压工程后，直接在 Antigravity 中开启新对话并**无缝衔接 M1a 实机复核 → M1b → M3**（M2 已完成）。
> 最后更新：2026-12-09

---

## 1. 开局直接发给新电脑 Antigravity 的续接指令

把下面这段话直接复制粘贴进另一台电脑 Antigravity 的第一轮消息即可：

```text
请先只读读取以下三份文件对齐全部上下文、硬红线和当前进度：
1. `CONTEXT.md`（工程根目录）
2. `HANDOFF.md`（工程根目录）
3. `docs/DESIGN-v2.md`（相对工程根目录）

读完后按 HANDOFF.md 里的「新电脑环境搭建」检查本机依赖与验证状态，等我指令再动手改动文件。
```

---

## 2. 当前进度与已验证基线（均已在原开发机实跑通过）

- **Git 提交链（`master`；当前 HEAD 以 `git log -1 --oneline` 为准）**：
  > 下表是 2026-12-09 导出时的历史快照；导出后又产生了新提交，哈希已不代表最新状态。
  - `0f417e7`（tag `m0-data-pipeline`）：设计基线 v3.3 + `data-pipeline/`
  - `d68fd82`：`electron-vite` + Vue 3 干净客户端骨架
  - `b17b56b`：首轮自审修正（lockfile 优先、prod CSP、冲突别名保留等）
  - `9165536`：M0 审核问题全量加固（补 `LICENSE` / `README.md`、`riotgames.pem`、去 `players[0]` 误回落、单飞轮询、`sandbox: true`）
  - `d424e5b`：M1a 核心实现（`ocr-worker/` + `ocrBridge.ts` + 冻结截图校准窗 + 合成回归）
  - `e33bd25`：根目录一键启动脚本 `启动助手.bat`
  - `b3247c2`：跨机交接文档 `HANDOFF.md`
  - `0ed7054`：M1a 二轮复审修复（英雄 `en` 映射/未知英雄降级、`hudScale` 持久化、未识别卡不劝刷、单槽 pHash 清旧卡、`warmup` 预热、窗口导航加固）
  - `b9830df`：**M2 主体**（实局 4K OCR/WGC 调优、商店出装条、选人助手、海克斯协同、托盘常驻、Hextech UI）
  - `a40d5a7`：OCR 模糊匹配/粘滞槽位保护/歧义卡对比、重扫按钮、AD 克制装
  - `eca910f`：**当时 HEAD**（战绩账本、LCU 云历史同步、10 人档案递归浏览、5 页 Editorial Parchment UI）

- **已验证通过的测试与实测指标**：
  1. **数据管线（`data-pipeline/`）**：`10/10` `unittest` 通过；`16.23` 核心包 `bundle_16.23.json` (`865,457 B`，含 `173` 英雄 ASCII `en` 键与六维伤害画像 `4,283 B`) + `aliases.json` (`5,497 B`) = `870,954 B` (`850.5 KB < 1 MB`)；`client/snapshots/` 的 bundle + aliases + manifest 与 `sha256sum.txt` 一致；涵盖 `173` 英雄、`237` 活跃海克斯、`357` 条 `16.22 -> 16.23` FDR 确认突变。可选 `bands_16.23.json`（`1,361,152 B`）只留在 `data-pipeline/dist/`，不随客户端核心快照打包。
     新增 **装备规则表** `item_rules.json`（`8,964 B`，`rules_version 16.23.1`，由 `build_item_rules.py` 产出、sha256 登记进 manifest）：`76` 条老版 id 归一、`134` 件不可购买项（含 `22xxxx` 强化授予件与 `77xxxx` 老版重复项）、`325` 件流派标注（ad 86 / ap 60 / tank 61 / support 12 / neutral 106）、`12` 条强化→装备授予映射、`ap/ad` 两张禁推表 + `pure_defense 9`；缺失或 Patch 不一致时客户端仅降级不阻断。**生成时间戳取源数据 mtime（不是构建时刻）**，所以重建是字节幂等的，快照 sha 不会无故漂移。方法论参考见 `docs/REF-HexBox-20261209.md`。
     快照另含两份证据字段：`hero_augment_items` 每行第 4/5 位是**同组对照组**（`ctrlGames/ctrlWins`），`core_builds` 每套第 4 位是**选择率**（万分比）——前者用来算相对 lift（选了这件的对局比没选高多少），后者用来区分"热门但胜率一般"与"冷门但真强"。P1 起 bundle 再带 `hero_damage_profile`（173 × 六维 `[phys, magic, burst, cc, heal, front]`，`damage_profile_source: item_share_clamped_v1`）：phys/magic 用「出装份额 7 成 + 标签先验 3 成」再按标签钳制（Marksman 魔法 ≤50%、Mage ≥60%、Tank 不钳制，Marksman+Mage 双标交给数据），后四维是粗启发式，只展示不驱动推荐。
  2. **OCR 识别进程（`ocr-worker/`）**：
     - `6/6` 单元测试 & `engine.py` NDJSON 子进程端到端识别通过，覆盖 `质变：` 前缀保护、`罪恶快感！`/`1322+3004` 碰撞消歧、`邦！` 短标题精确命中、折叠态不递增轮次、仅卡片区 63 位 AC pHash、`3 -> 4` 卡自动回退、精确 HUD 缩放查表、`warmup` 预热与单槽 pHash 清旧卡；
     - `eval_regression.py --synthetic-self-test --count 40`（`16:9` 1920x1080 & `21:9` 2560x1080 × `100%` & `80%` × `3/4` 卡微软雅黑合成图、**不含实机抓屏耗时**）：`40/40 (100%)` 命中、`0` 误识、`0` 拒帧、`P50 = 142.51 ms`、`P95 = 408.67 ms`（仅验证核心链路；**`n=40` 零误识的 95% Wilson 上界为 `8.76%`，不替代真对局 `n ≥ 300` 门禁**）。
     - **原开发机 4K 实局已验证**（`CONTEXT.md`，2026-12-08）：Sona / Teemo / Jhin / Nautilus / Twisted Fate 对局中单帧 OCR 约 `24–69 ms`；持久 WGC 抓屏、3/4 卡模板与层 2 自标定已跑通。
  3. **局内已选强化直读（P0-1）**：`localClient.ts` 在本人上任何键名含 `augment` 的子树里捞 id（只认 `bundle.augments` 的键，且跳过 `items/scores`——augment 与 item 有 37 个 id 重叠），`index.ts` 的 `syncLiveSelectedAugments()` 只做增补并回填 `rounds[].pickedId`；手动取消的卡进黑名单，不会被下一 tick 补回。**这是命中率与联动生效的前提**。
  4. **local 局补 `gameId`（P0-2）**：复用 `/lol-gameflow/v1/session` 顺带读 `gameData.gameId`（零额外请求）；`upsertMergedCloudMatches` 修正为"同 gameId 也合并"（原本直接跳过，导致 live 局的 `selectedAugments` 永远补不上），合并逻辑抽到 `shared/matchMerge.ts` 并保留本地 `rounds`。
  5. **伤害字段体检（P0-3）**：设置 → 排障 → 「🧪 伤害字段体检」，dump 最近一局 `participants[].stats` 的键名，判定 LCU 是否提供 `physical/magicDamageDealtToChampions`。
  6. **伤害证据收缩（P0-4）**：硬阈值 `≥12 局` 改为 `weight = n/(n+8)`（1 局即 1/9，8 局 0.5），「本地实测」文案要求五名敌人**每人 ≥8 局**，新增 `measuredMinGames`。
  3. **桌面客户端（`client/`）**：`npm run typecheck`、`npm run build`（含 prod `connect-src 'none'` `<meta>` CSP + `setWindowOpenHandler`/`will-navigate` 拦截）、`npm test`（Node `v22.23.4` / `v24` 均通过，`28/28`，含 `resolveHeroIdFromLive`、未知英雄不回退、`未识别` 槽位、出装/选人/战绩/评分、对位三档改写、0–100 分数与五档（三卡 + 图鉴）、伤害读数三态来源、阵容缺口/硬门、局内已选强化扫描、云端记录合并、伤害证据收缩、命中率口径（分母只算真做了选择的轮次）等验证）。生产 `<meta>` CSP 的 `img-src` 已放行 `hex-asset:`，与 `windowManager.setupStrictCsp()` 的 header CSP 保持一致，避免图标被交集策略拦截。

---

## 3. 待在新电脑复核 & 未验证清单（切勿当作已验证）

1. **新电脑真实国服 `KIWI` 环境复核**（原开发机已跑通，但机型 / 权限 / 路径仍需逐项确认）：
   - 确认 WeGame 启动后的 `LeagueClientUx.exe` 与 `League of Legends.exe` 权限级别、`lockfile` 真实路径；
   - 确认 `2999` 接口 `gameMode == "KIWI"`、`allPlayers[].summonerSpells[].rawDisplayName` 中的 `Augment_ARAM_` 字段格式，以及 `riotgames.pem` 对本地 `2999` / LCU 的实际 TLS 握手通过；
   - 实局复核「单槽 1 次独立免费刷新」机制，并**确认卡片真实像素尺寸究竟随哪个设置（游戏内 HUD 缩放 vs 分辨率）变化**；同时实测持久 WGC 抓屏会话与真实单帧（含抓屏）延迟；
   - 若客户端以管理员运行或经 WeGame 提权，确认 `elevationBlocked` 检测与提示符合预期。
2. **M1a 真图硬门禁（建议在进入 M1b 前补齐）**：
   - 原开发机 4K 实局已验证基础链路，但**尚未完成覆盖 `≥2` 宽高比 × `≥2` UI 缩放的 `n ≥ 300` 真图清单**；
   - 在真实对局里按 `Ctrl+Shift+F8` 用冻结截图校准窗完成 `3 卡` 与 `4 卡（烬地图）` 的锚点/标题/图标标定；
   - 采集 `n ≥ 300` 帧真实选卡截图后运行：`eval_regression.py --manifest <真图manifest.jsonl>`
   - 门禁标准：命中率 `≥ 95%`（Wilson 下界 `≥ 92%`）、误识 `= 0`（Wilson 95% 上界 `≤ 1.3%`）、拒帧率 `< 5%`、单帧 `P95 ≤ 250 ms`、端到端 `≤ 1200 ms`。
3. **后续里程碑**：M2 已完成；M1a 批量门禁补齐后进入 **M1b**（GitHub Actions 每日构建 + 客户端原子热更新 + 16 态诊断页 + 双视图/托盘）→ **M3**（见 `docs/DESIGN-v2.md` §5.2）。

---

## 4. 新电脑环境搭建与恢复步骤

以下命令均假设当前目录为**你解压后的工程根目录**（下称工程根；原开发机示例 `D:\Projects\hex-aram-helper`，路径不固定）：

### 4.1 必备基础环境
- **Node.js `22.6+`（建议 `v24` LTS）**：`client/npm test` 依赖原生 `--experimental-strip-types`。
- **Python `3.11–3.14`（原开发机用 `3.14`；`data-pipeline` 本身只要求 `3.10+`）**、**Git**。

### 4.2 一键恢复依赖与自检（PowerShell 5.1，注意用 `;` 不用 `&&`）

```powershell
# 以下命令均从工程根目录开始
# 1. 恢复桌面客户端依赖并验证
Set-Location client
npm install
npm run typecheck; npm run build; npm test

# 2. 创建 ocr-worker 虚拟环境并安装识别依赖
Set-Location ..\ocr-worker
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -r requirements.txt

# 3. 跑通数据管线 + OCR 单测（首次跑 RapidOCR 会自动缓存几十 MB 的 rec 模型）
Set-Location ..
python -X utf8 -m unittest discover -s data-pipeline/tests -v
.\ocr-worker\.venv\Scripts\python.exe -X utf8 -m unittest discover -s ocr-worker/tests -v
```

### 4.3 直接启动客户端
- 双击根目录 [启动助手.bat](启动助手.bat)（或进 `client/` 跑 `npm run dev` 热重载调试）。

---

## 5. 与用户协作的核心习惯备忘（同步原环境要点）

- **默认只读分析，先出方案再动手**：未收到用户明确执行指令（如「直接改」「继续开发」「跑一下」）前，不直接改文件或做高副作用操作；对新需求先反向核对是否重复/冲突及更省事的替代方案。
- **事实边界严格**：查资料的、实际跑通的、推测的、未实测的一定分开说，未亲眼见到命令输出前绝不宣称「已通过/已完成」。
- **中文同事风，结论前置**：先说 1～3 句结论和下一步，需求有分叉时用选择题提问（带 1 个推荐项）。
- **代码做减法、不砍校验**：优先复用与标准库，不破坏 `LICENSE` / `CC BY-NC 4.0` 许可隔离、`connect-src 'none'`、`sandbox: true`、纯只读红线。
- **文件存放**：路径以实际工程根目录为准（原开发机约定为 D 盘 `D:\Projects\...`，换机后不必照搬）；多轮长开发后提醒用户先同步 `CONTEXT.md` 再 `/compact` 精简上下文。
