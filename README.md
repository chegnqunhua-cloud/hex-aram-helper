# 海克斯大乱斗本地决策助手（hex-aram-helper）

面向国服《英雄联盟》「海克斯大乱斗（ARAM: Mayhem，内部模式代号 `KIWI`）」的 Windows 桌面**本地只读**辅助工具，坚持**免登录、零付费、普通用户态、零内存读写/零注入/零键鼠模拟**。

## 当前进度（诚实口径）

- **M0（已完成）**：
  - `data-pipeline/`：完成 DDragon / CommunityDragon / `czgreat/aramhex-data` 拉取、ID 对账（含 `en` 英文内部名映射）、防递归贝叶斯先验融合、BH/FDR 突变熔断、女神泪合并、单槽独立刷新期望 `E[single]` 构建与单元测试（核心包 `< 1 MB`）。
  - `client/`：完成干净 MIT `Electron + Vue 3 + TypeScript` 客户端骨架与根目录 `启动助手.bat`，包含只读 LCU / `2999` 采集、`riotgames.pem` 回环 TLS 校验、离线快照校验加载、173 英雄图鉴浏览及 3/4 卡透明穿透模拟浮窗。
- **M1a（已实机验证；`n ≥ 300` 批量真图门禁仍建议补跑）**：
  - `ocr-worker/`：已完成 WGC 主抓图/`mss` 回退、4 统计量锚点、63 位 AC pHash 去重与单槽刷新追踪、`PP-OCRv5 mobile rec` 批推理、四级封闭集匹配、`3 → 4` 卡自动回退及独立可获焦冻结截图校准窗；合成图回归自测已通，并已在原开发机 4K `KIWI` 实局跑通（Sona / Teemo / Jhin / Nautilus / Twisted Fate，单帧 OCR 约 `24–69 ms`，见 `CONTEXT.md`）。**仍建议在覆盖 ≥2 宽高比 × ≥2 UI 缩放的 `n ≥ 300` 真图清单上补跑 `eval_regression.py` 门禁。**
- **M2（已完成）**：
  - `client/`：商店出装条与递归散件差、选人助手/五阵容分析、战绩账本 + LCU 云历史同步、10 人递归档案、本地 `0–100` 评分与 MVP、可选 OpenAI 兼容 AI 复盘、托盘常驻，以及 5 页 Editorial Parchment 主界面（总览 / 数据 / 战绩 / 对局 / 设置）。
- **M1b–M3（后续里程碑）**：见 [DESIGN-v2.md](docs/DESIGN-v2.md) §5.2。

> 说明：目前可通过根目录 `启动助手.bat` 或 `npm run dev` 启动桌面端，使用图鉴、模拟浮窗、实盘识卡、选人/出装建议与战绩复盘。首次在另一台机器使用实盘识卡前，请按 `HANDOFF.md` 第 4.2 节初始化 `ocr-worker/.venv`，并在真实 `KIWI` 对局里按 `Ctrl+Shift+F8` 完成该机型的标定。

## 许可与声明（必读）

- **自有源码（`data-pipeline/`、`ocr-worker/`、`client/`）**：采用 **MIT License**（见 [LICENSE](LICENSE)）。
- **派生统计数据包（`data-pipeline/dist/` 与 `client/snapshots/`）**：遵循上游 `https://github.com/czgreat/aramhex-data` 的 **CC BY-NC 4.0** 协议（署名、**严禁商用**）。若需二次分发或 Fork，请保留 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 并遵守非商用限制。
- **游戏静态资源声明**：英雄、装备、召唤师技能与强化名称及后续按需拉取的图标归属 Riot Games（Data Dragon / CommunityDragon），本项目与 Riot Games / 腾讯无任何关联或背书。

## 目录结构

```text
hex-aram-helper/           # 工程根目录（本文件所在目录）
├── docs/                   # 设计文档（DESIGN-v2.md 为当前 v3.3 基线）
├── data-pipeline/          # Python 离线数据管线（无第三方依赖，stdlib only）
├── ocr-worker/             # Python OCR 识别子进程（WGC + RapidOCR）
├── client/                 # Electron + Vue 3 + TypeScript 本地客户端
│   ├── certs/              # Riot 官方自签名根证书 (riotgames.pem)
│   └── snapshots/          # 随包核心 < 1 MB 纯数值快照（bundle + aliases + item_rules；bands 仅留在 data-pipeline/dist）
├── CONTEXT.md              # 工程上下文与硬性红线
├── LICENSE                 # MIT 许可全文 + 派生数据 CC BY-NC 4.0 提示
└── THIRD_PARTY_NOTICES.md  # 第三方来源与许可隔离说明
```

## 常用开发与验证命令

> 以下命令均从**工程根目录**（本文件所在目录）执行，不依赖任何固定的绝对路径。

### 1. 数据管线（Python 3.10+）

```powershell
python -X utf8 data-pipeline/fetch_sources.py
python -X utf8 data-pipeline/build_bundle.py
python -X utf8 data-pipeline/build_item_rules.py   # 必须在 build_bundle 之后：要读 bundle 的 patch
python -X utf8 -m unittest discover -s data-pipeline/tests -v
```

> `build_item_rules.py` 生成 `item_rules.json`（出装规则表：id 归一、不可购买项、装备流派、禁推策略、
> 强化→装备授予），并把 sha256/版本号登记进 `dist/manifest.json`。规则表缺失或 Patch 不一致时客户端
> 只降级不阻断（退回内置兜底判定），设置页"出装规则表"一行会显示当前状态。

### 2. 客户端（Node 22.6+ / npm）

```powershell
cd client
npm install
npm run typecheck
npm run build
npm test
npm run dev
```

### 3. OCR worker（Python 3.11–3.14）

```powershell
cd ..\ocr-worker          # 若刚做完上一节，先回到工程根目录
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -X utf8 -m unittest discover -s tests -v
```
