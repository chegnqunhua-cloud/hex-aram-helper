@echo off
setlocal
chcp 65001 >nul
title 海克斯大乱斗本地决策助手 - 启动中

cd /d "%~dp0client" || (
  echo [错误] 未找到 client 目录
  pause
  exit /b 1
)

if exist "C:\Program Files\nodejs\node.exe" set "PATH=C:\Program Files\nodejs;%PATH%"

where node >nul 2>nul || (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 22+ 后重试。
  pause
  exit /b 1
)

if not exist "node_modules\electron\dist\electron.exe" (
  echo [首次运行] 正在安装客户端依赖，请稍候...
  call npm install
  if errorlevel 1 (
    echo [错误] npm install 失败，请检查网络或 Node 环境。
    pause
    exit /b 1
  )
)

rem OCR 环境缺失只提示、不阻塞图鉴与模拟浮窗
if not exist "..\ocr-worker\engine.py" (
  echo [提示] 未找到 ocr-worker\engine.py，实盘识卡将不可用。
)
if exist "..\ocr-worker\engine.py" if not exist "..\ocr-worker\.venv\Scripts\python.exe" (
  echo [提示] 未检测到 ocr-worker\.venv，实盘识卡将不可用；
  echo        请先按 HANDOFF.md 第 4.2 节或 bootstrap_new_pc.ps1 初始化 OCR 环境。
)

rem 源码/配置比 out\main\index.js 新时自动重建，避免启动旧构建
node -e "const fs=require('fs'),path=require('path');const out='out/main/index.js';if(!fs.existsSync(out))process.exit(1);const outT=fs.statSync(out).mtimeMs;let newest=0;const walk=(p)=>{const s=fs.statSync(p);if(s.isDirectory()){for(const f of fs.readdirSync(p))walk(path.join(p,f));}else{newest=Math.max(newest,s.mtimeMs);}};for(const r of ['src','electron.vite.config.ts','package.json','tsconfig.json','tsconfig.node.json','tsconfig.web.json'])if(fs.existsSync(r))walk(r);process.exit(newest>outT?1:0)"
if errorlevel 1 (
  echo [构建] 检测到源码或配置更新，正在重新编译客户端...
  call npm run build
  if errorlevel 1 (
    echo [错误] npm run build 失败。
    pause
    exit /b 1
  )
)

start "" "%CD%\node_modules\electron\dist\electron.exe" .
exit /b 0
