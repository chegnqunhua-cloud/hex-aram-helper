# 换机开发指南（2026-12-10 导出版）

> 这份文件只回答一件事：**把压缩包解到另一台电脑后，怎么在 10 分钟内恢复成可开发、可运行的状态，以及哪些东西故意没打进来。**
> 恢复完先读 `HANDOFF.md`（现状与未验证项），再读 `docs/CHANGES-20261210.md`（为什么这轮这样改）。

---

## 1. 包里有什么 / 没什么

| 已包含 | 说明 |
|---|---|
| `client/src`、`client/tests`、配置（`electron.vite.config.ts`、`tsconfig*.json`、`package.json`） | 桌面客户端全部源码 |
| `client/snapshots`（bundle 865,457 B + aliases + item_rules + manifest + sha256sum） | **离线数据包，开箱可用，不需要重新抓数据** |
| `data-pipeline`（脚本 + `rules/` + `fixtures/` + `tests/` + `dist/` + `cache/` 18 MB） | 缓存一起打了，重建 bundle 时不用重新下载上游 |
| `ocr-worker`（`*.py` + `requirements.txt` + `tests/`） | OCR 源码 |
| `docs/`（3 份 HexBox 分析 + 设计 + 变更分析） | 全部方案文档 |
| `.git`（完整历史；当前 HEAD 以 `git log -1 --oneline` 为准） | **本仓库没有 remote，这是唯一的版本历史，务必当备份保留** |
| `bootstrap_new_pc.ps1`、`启动助手.bat`、`SETUP-new-machine.md` | 恢复脚本与说明 |

| 故意排除 | 体积 | 恢复方式 |
|---|---|---|
| `client/node_modules` | 365 MB | `npm install`（约 1–3 分钟） |
| `ocr-worker/.venv` | 350 MB | `python -m venv .venv` + `pip install -r requirements.txt`（首次会下载 RapidOCR 模型，几十 MB） |
| `client/out`、`client/dist` | ~1 MB | `npm run build` 或首次启动时自动重建 |
| `__pycache__`、`logs/` | 小 | 自动生成 / 日志含本机路径，不含 |

**为什么不打包 node_modules 和 .venv**：这两个目录里有大量绝对路径与平台相关二进制，换机器直接拷过来经常坏（尤其 `.venv` 里的 `python.exe` 会指向旧机的 Python 安装路径）。重装比修补可靠。

---

## 2. 前置环境（一次装好）

| 必需 | 版本 | 为什么 |
|---|---|---|
| **Node.js** | **22.6+**（建议 v24 LTS） | `npm test` 用 `node --test --experimental-strip-types`，低版本没有该标志 |
| **Python** | 3.11–3.14（`data-pipeline` 只要求 3.10+） | 数据管线 + OCR worker |
| **Git**（可选但强烈建议） | 任意 | 保留提交历史、看 `git log` |
| Windows | 10/11 | 本项目依赖 2999 端口、Windows Graphics Capture、热键 |

游戏客户端不开也能开发：图鉴、模拟浮窗、战绩复盘、数据页全部可用，只有"实盘识卡"需要游戏在跑。

---

## 3. 恢复（两步）

### 3.1 一键脚本（推荐）

```powershell
# 先在 PowerShell 中 cd 到你解压的工程根目录，再执行下一行
powershell -ExecutionPolicy Bypass -File .\bootstrap_new_pc.ps1
```

脚本做五件事，每步都有 `[ok]` / `[warn]` / `[fail]`：

1. 校验 node / python 版本（node < 22.6 直接判失败）
2. `client` 里 `npm install`（已有 `node_modules` 则跳过）
3. `ocr-worker` 建 venv 并装依赖（`-SkipOcr` 可跳过）
4. **用 `manifest.json` 里的 sha256 逐文件校验快照**（防止换机时被 CRLF 转换破坏）
5. 自检：`typecheck` → `npm test` → 管线单元测试 → OCR 单元测试

参数：`-SkipOcr`（不装 OCR）、`-SkipTests`（只装不测）、`-Force`（强制重装）。

**期望输出**：`all checks passed`，退出码 0。若第 4 步报 `sha256 mismatch`，见第 6 节。

### 3.2 手动步骤（脚本不可用时）

```powershell
# 以下命令均从工程根目录开始
# 客户端
cd client
npm install
npm run typecheck; npm run build; npm test

# OCR
cd ..\ocr-worker
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -r requirements.txt

# 数据管线
cd ..
python -X utf8 -m unittest discover -s data-pipeline/tests -v
```

### 3.3 启动

双击根目录 `启动助手.bat`，或 `cd client; npm run dev`（热重载调试）。

---

## 4. 数据包：不需要重建

`client/snapshots/` 里已经是可直接加载的成品（启动时校验 sha256）：

| 文件 | 体积 |
|---|---|
| `bundle_16.23.json` | 865,457 B（845 KB，上限 1 MB） |
| `aliases.json` | 5,497 B |
| `item_rules.json` | 8,964 B |
| `manifest.json` + `sha256sum.txt` | 登记校验和 |

**只在需要更新数据时**才重建（`data-pipeline/cache` 已随包，无需重新抓上游）：

```powershell
# 从工程根目录执行
python -X utf8 data-pipeline/build_bundle.py      # 产出 dist/bundle_16.23.json
python -X utf8 data-pipeline/build_item_rules.py  # 产出 dist/item_rules.json 并登记 manifest
# 手动同步到 client/snapshots 后重算 sha（注意：生成时间戳取源缓存 mtime，重建是幂等的）
```

---

## 5. 不随包的个人数据（想迁移请单独拷）

以下都在 **`%APPDATA%\hex-aram-helper-client\`**，属于使用数据而非工程文件：

| 路径 | 内容 | 要不要拷 |
|---|---|---|
| `history\matches.jsonl` | 本机对局记录（含 `rounds` 推荐历史） | 想保留战绩与命中率数据就拷 |
| `history\aggregates.json` | 汇总缓存（可重建） | 不必 |
| `settings.json` / AI 配置 | 主题、UI 缩放、AI 模型配置与 **API Key** | 想要同样配置就拷，**注意密钥** |
| `logs\` | 运行日志（含本机路径） | 不必 |

---

## 6. 常见坑

| 症状 | 原因 | 处理 |
|---|---|---|
| 快照 `sha256 mismatch` | 换机解压/编辑器把 LF 转成 CRLF | 仓库根有 `.gitattributes` 强制 `eol=lf`，用 `git checkout -- client/snapshots` 重取；或重新生成快照 |
| 启动后白屏 / 图标不显示 | 生产 CSP 的 `img-src` 未放行 `hex-asset:` | 已修（`electron.vite.config.ts` 与主进程头一致），若仍出现查 `windowManager.setupCsp` |
| 实盘识卡不可用 | 没建 `.venv` 或没装 `windows-capture` | 重跑 `bootstrap_new_pc.ps1`（去掉 `-SkipOcr`） |
| 首次识卡很慢 | RapidOCR 在下载 rec 模型 | 等一次即可，之后走本地缓存 |
| 云端同步 / 选人窗失效 | 游戏以管理员运行，助手是普通权限 | 右键 `启动助手.bat` 以管理员启动 |
| `npm test` 报 `--experimental-strip-types` 未知 | Node < 22.6 | 升级 Node |

---

## 7. 文档阅读顺序（接手建议）

1. **`SETUP-new-machine.md`**（本文）—— 先把环境跑起来
2. **`HANDOFF.md`** —— 现状、已验证基线、**未验证清单**（别把未验证当已验证）
3. **`docs/CHANGES-20261210.md`** —— 为什么这轮要改数据入口：真实日志里三个功能空转的证据与四条 P0 的取舍
4. **`docs/DESIGN-v2.md`** —— 产品设计口径（注意其中已修正的失真项）
5. **`docs/REVIEW-HexBox-full-20261210.md`** —— 竞品全量逆向与差距矩阵（含 P1/P2 待办）
6. **`docs/REF-HexBox-20261209.md`** —— 更早的竞品速写（保留作背景）

---

## 8. 当前状态快照（2026-12-10 01:20）

- 导出快照时 HEAD：`800e684` feat(data-intake): reconnect the signals that made three features silently dead（**当前 HEAD 以 `git log -1 --oneline` 为准**；导出后又新增了提交）
- 门禁：数据管线 `10/10`、客户端 `28/28`、`typecheck` 0 错、`build` 通过、两处 `sha256sum -c` 全绿
- **待实机验证（两件，都影响后续取舍）**
  1. 局内是否读到已选强化 → 设置 → 排障 → 「局内已选强化直读」是否显示 `直读 N 张`
  2. LCU 是否提供伤害分项 → 打完一局 + 同步云端 → 「🧪 伤害字段体检」的 `hasPhysical / hasMagic`
- 未做清单与理由：见 `docs/CHANGES-20261210.md` §7.6
