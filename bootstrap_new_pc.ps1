#Requires -Version 5.1
<#
.SYNOPSIS
    One-shot bootstrap for a fresh machine: node deps, python venv, snapshot
    integrity, then a self-check.

.DESCRIPTION
    Written for PowerShell 5.1 (no && / no ternary). Output is ASCII-only on
    purpose: 5.1 decodes .ps1 as ANSI, so non-ASCII literals would garble.

    Steps:
      1. verify Node >= 22.6 and Python >= 3.10
      2. client: npm install (skipped when node_modules already present)
      3. ocr-worker: venv + pip install -r requirements.txt (skipped with -SkipOcr)
      4. verify client/snapshots against manifest.json sha256
      5. optional self-check: typecheck, build, node tests, pipeline tests

.PARAMETER SkipOcr
    Do not create / update ocr-worker/.venv (UI and data pages still work,
    live card recognition will be unavailable).

.PARAMETER SkipTests
    Only install and verify, do not run typecheck/build/test.

.PARAMETER Force
    Reinstall node_modules and venv even when they already exist.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\bootstrap_new_pc.ps1
#>
[CmdletBinding()]
param(
    [switch]$SkipOcr,
    [switch]$SkipTests,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$failures = New-Object System.Collections.Generic.List[string]
$started = Get-Date

function Write-Step([string]$text) {
    Write-Host ""
    Write-Host ("== " + $text) -ForegroundColor Cyan
}
function Write-Ok([string]$text) {
    Write-Host ("   [ok] " + $text) -ForegroundColor Green
}
function Write-Warn2([string]$text) {
    Write-Host ("   [warn] " + $text) -ForegroundColor Yellow
}
function Write-Fail([string]$text) {
    Write-Host ("   [fail] " + $text) -ForegroundColor Red
    $script:failures.Add($text)
}

function Get-CommandVersion([string]$exe, [string[]]$argList) {
    try {
        $out = & $exe @argList 2>&1
        if ($null -eq $out) { return $null }
        return ($out | Select-Object -First 1).ToString().Trim()
    } catch {
        return $null
    }
}

Write-Host ""
Write-Host "hex-aram-helper :: new machine bootstrap" -ForegroundColor White
Write-Host ("root: " + $root)

# ---------------------------------------------------------------- 1. toolchain
Write-Step "1/5 toolchain"

$nodeVer = Get-CommandVersion 'node' @('--version')
if (-not $nodeVer) {
    Write-Fail "Node.js not found in PATH (need 22.6+, v24 LTS recommended)"
} else {
    $major = 0
    $minor = 0
    if ($nodeVer -match '^v(\d+)\.(\d+)') {
        $major = [int]$Matches[1]
        $minor = [int]$Matches[2]
    }
    if ($major -gt 22 -or ($major -eq 22 -and $minor -ge 6)) {
        Write-Ok ("node " + $nodeVer)
    } else {
        Write-Fail ("node " + $nodeVer + " is too old: need 22.6+ for --experimental-strip-types")
    }
}

$pyExe = $null
foreach ($candidate in @('python', 'py')) {
    $ver = Get-CommandVersion $candidate @('--version')
    if ($ver -and $ver -match 'Python\s+3\.(\d+)') {
        $pyMinor = [int]$Matches[1]
        if ($pyMinor -ge 10) {
            $pyExe = $candidate
            Write-Ok ($candidate + " " + $ver)
            break
        } else {
            Write-Warn2 ($candidate + " " + $ver + " is older than 3.10")
        }
    }
}
if (-not $pyExe) {
    Write-Warn2 "python 3.10+ not found: data-pipeline and ocr-worker will not run"
}

# ------------------------------------------------------------- 2. node install
Write-Step "2/5 client dependencies"
$clientDir = Join-Path $root 'client'
$nodeModules = Join-Path $clientDir 'node_modules'
if (-not (Test-Path $nodeModules) -or $Force) {
    Push-Location $clientDir
    try {
        Write-Host "   npm install ..."
        & npm install
        if ($LASTEXITCODE -ne 0) { Write-Fail "npm install failed (exit $LASTEXITCODE)" }
        else { Write-Ok "npm install done" }
    } finally {
        Pop-Location
    }
} else {
    Write-Ok "node_modules already present (use -Force to reinstall)"
}

# ---------------------------------------------------------------- 3. python venv
Write-Step "3/5 OCR worker virtualenv"
$ocrDir = Join-Path $root 'ocr-worker'
$venvPython = Join-Path $ocrDir '.venv\Scripts\python.exe'
if ($SkipOcr) {
    Write-Warn2 "skipped by -SkipOcr: live card recognition will be unavailable"
} elseif (-not $pyExe) {
    Write-Warn2 "skipped: no usable python"
} elseif ((Test-Path $venvPython) -and -not $Force) {
    Write-Ok ".venv already present (use -Force to recreate)"
} else {
    Push-Location $ocrDir
    try {
        & $pyExe -m venv .venv
        if ($LASTEXITCODE -ne 0) {
            Write-Fail "venv creation failed"
        } else {
            & $venvPython -m pip install --upgrade pip --quiet
            Write-Host "   pip install -r requirements.txt ... (downloads RapidOCR models on first run)"
            & $venvPython -m pip install -r requirements.txt
            if ($LASTEXITCODE -ne 0) { Write-Fail "pip install failed" }
            else { Write-Ok "ocr-worker venv ready" }
        }
    } finally {
        Pop-Location
    }
}

# ------------------------------------------------------- 4. snapshot integrity
Write-Step "4/5 snapshot integrity"
$snapDir = Join-Path $clientDir 'snapshots'
$manifestPath = Join-Path $snapDir 'manifest.json'
if (-not (Test-Path $manifestPath)) {
    Write-Fail "client/snapshots/manifest.json missing: data bundle not shipped with this copy"
} else {
    $manifest = Get-Content $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $defaultPatch = $manifest.default_patch
    $patchInfo = $manifest.patches.$defaultPatch
    $checks = @()
    if ($patchInfo) {
        $checks += @{ file = $patchInfo.bundle; sha = $patchInfo.sha256 }
    }
    if ($manifest.item_rules) {
        $checks += @{ file = $manifest.item_rules.file; sha = $manifest.item_rules.sha256 }
    }
    if ($manifest.aliases) {
        $checks += @{ file = $manifest.aliases.file; sha = $manifest.aliases.sha256 }
    }
    foreach ($c in $checks) {
        $p = Join-Path $snapDir $c.file
        if (-not (Test-Path $p)) {
            Write-Fail ($c.file + " missing")
            continue
        }
        $actual = (Get-FileHash -Path $p -Algorithm SHA256).Hash.ToLower()
        if ($actual -eq ([string]$c.sha).ToLower()) {
            $sizeKb = [math]::Round((Get-Item $p).Length / 1024)
            Write-Ok ($c.file + " (" + $sizeKb + " KB, sha ok)")
        } else {
            Write-Fail ($c.file + " sha256 mismatch: files may have been altered or line endings converted")
        }
    }
}

# --------------------------------------------------------------- 5. self-check
Write-Step "5/5 self-check"
if ($SkipTests) {
    Write-Warn2 "skipped by -SkipTests"
} else {
    Push-Location $clientDir
    try {
        Write-Host "   npm run typecheck ..."
        & npm run typecheck
        if ($LASTEXITCODE -ne 0) { Write-Fail "typecheck failed" } else { Write-Ok "typecheck ok" }

        Write-Host "   npm test ..."
        & npm test
        if ($LASTEXITCODE -ne 0) { Write-Fail "client tests failed" } else { Write-Ok "client tests ok" }
    } finally {
        Pop-Location
    }

    if ($pyExe) {
        Write-Host "   pipeline unittest ..."
        & $pyExe -X utf8 -m unittest discover -s (Join-Path $root 'data-pipeline\tests') 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { Write-Fail "pipeline tests failed" } else { Write-Ok "pipeline tests ok" }
    }
    if ((Test-Path $venvPython) -and (-not $SkipOcr)) {
        Write-Host "   ocr-worker unittest ..."
        & $venvPython -X utf8 -m unittest discover -s (Join-Path $ocrDir 'tests') 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { Write-Fail "ocr-worker tests failed" } else { Write-Ok "ocr-worker tests ok" }
    }
}

# -------------------------------------------------------------------- summary
$elapsed = [math]::Round(((Get-Date) - $started).TotalSeconds)
Write-Host ""
Write-Host ("done in " + $elapsed + "s") -ForegroundColor White
if ($failures.Count -eq 0) {
    Write-Host "all checks passed. next step: run the start-helper .bat in the repo root, or: cd client; npm run dev" -ForegroundColor Green
    exit 0
} else {
    Write-Host ("failed checks: " + $failures.Count) -ForegroundColor Red
    foreach ($f in $failures) { Write-Host ("  - " + $f) -ForegroundColor Red }
    exit 1
}
