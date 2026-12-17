[CmdletBinding()]
param(
    [switch]$Reconfigure,
    [switch]$ForceDeps,
    [switch]$CheckOnly,
    [switch]$NonInteractive,
    [switch]$NoPause
)

$ErrorActionPreference = "Stop"
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$AppRoot = Split-Path -Parent $PSScriptRoot

function Write-Step([string]$Message) {
    Write-Host ""
    Write-Host "=== $Message ===" -ForegroundColor Cyan
}

function Refresh-ProcessPath {
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $parts = @()
    if ($machinePath) { $parts += $machinePath }
    if ($userPath) { $parts += $userPath }
    $env:Path = ($parts -join ";")
}

function Test-NodeVersion([string]$NodeExe) {
    if (-not $NodeExe -or -not (Test-Path $NodeExe)) {
        return $null
    }
    try {
        $raw = & $NodeExe -v 2>$null
        if (-not $raw) { return $null }
        $verText = $raw.Trim().TrimStart("v")
        $ver = [Version]$verText
        if ($ver -ge [Version]"22.13.0") {
            return $ver
        }
        return $null
    } catch {
        return $null
    }
}

function Find-NodeExe {
    $candidates = New-Object System.Collections.Generic.List[string]
    $candidates.Add((Join-Path $AppRoot "runtime\node\node.exe"))
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) {
        $candidates.Add($cmd.Source)
    }
    if ($env:ProgramFiles) {
        $candidates.Add((Join-Path $env:ProgramFiles "nodejs\node.exe"))
    }
    if ($env:LOCALAPPDATA) {
        $candidates.Add((Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe"))
    }

    foreach ($candidate in $candidates) {
        if (-not $candidate) { continue }
        $ver = Test-NodeVersion -NodeExe $candidate
        if ($null -ne $ver) {
            return @{
                Exe = $candidate
                Version = $ver
            }
        }
    }
    return $null
}

function Find-NpmCmd([string]$NodeExe) {
    if ($NodeExe) {
        $nodeDir = Split-Path -Parent $NodeExe
        $siblingNpm = Join-Path $nodeDir "npm.cmd"
        if (Test-Path $siblingNpm) {
            return $siblingNpm
        }
    }
    $cmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) {
        return $cmd.Source
    }
    $cmdAlt = Get-Command npm -ErrorAction SilentlyContinue
    if ($cmdAlt -and $cmdAlt.Source) {
        return $cmdAlt.Source
    }
    return $null
}

function Install-NodePortable {
    Write-Host "Скачиваю переносимый Node.js 24 в runtime\node..." -ForegroundColor Yellow
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $shasumsUrl = "https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt"
    $shasums = (Invoke-WebRequest -Uri $shasumsUrl -UseBasicParsing).Content
    $match = [regex]::Match($shasums, "(node-v24\.\d+\.\d+-win-x64\.zip)")
    if (-not $match.Success) {
        throw "Не удалось определить архив Node.js v24 для Windows x64 из $shasumsUrl"
    }
    $zipName = $match.Groups[1].Value
    $folderName = $zipName -replace "\.zip$", ""
    $zipUrl = "https://nodejs.org/dist/latest-v24.x/$zipName"
    $tempZip = Join-Path $env:TEMP $zipName
    $extractRoot = Join-Path $env:TEMP ("pulse-node-" + [Guid]::NewGuid().ToString("N"))

    try {
        Invoke-WebRequest -Uri $zipUrl -OutFile $tempZip -UseBasicParsing
        New-Item -ItemType Directory -Path $extractRoot -Force | Out-Null
        Expand-Archive -Path $tempZip -DestinationPath $extractRoot -Force
        $sourceDir = Join-Path $extractRoot $folderName
        if (-not (Test-Path (Join-Path $sourceDir "node.exe"))) {
            throw "Архив Node.js повреждён: отсутствует node.exe"
        }
        $runtimeNodeDir = Join-Path $AppRoot "runtime\node"
        if (Test-Path $runtimeNodeDir) {
            Remove-Item -Path $runtimeNodeDir -Recurse -Force
        }
        New-Item -ItemType Directory -Path (Split-Path -Parent $runtimeNodeDir) -Force | Out-Null
        Move-Item -Path $sourceDir -Destination $runtimeNodeDir
    } finally {
        if (Test-Path $tempZip) { Remove-Item -Path $tempZip -Force -ErrorAction SilentlyContinue }
        if (Test-Path $extractRoot) { Remove-Item -Path $extractRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

function Read-EnvValue([string]$EnvPath, [string]$Key) {
    if (-not (Test-Path $EnvPath)) { return "" }
    foreach ($line in (Get-Content -Path $EnvPath -Encoding UTF8)) {
        $trimmed = $line.Trim()
        if (-not $trimmed -or $trimmed.StartsWith("#")) { continue }
        $idx = $trimmed.IndexOf("=")
        if ($idx -lt 1) { continue }
        if ($trimmed.Substring(0, $idx).Trim() -eq $Key) {
            return $trimmed.Substring($idx + 1).Trim()
        }
    }
    return ""
}

function Find-ZenExe([string]$EnvPath) {
    $candidates = New-Object System.Collections.Generic.List[string]
    $customZen = Read-EnvValue -EnvPath $EnvPath -Key "ZEN_PATH"
    if ($customZen) {
        $candidates.Add($customZen)
    }
    $candidates.Add((Join-Path $AppRoot "runtime\zen\zen.exe"))
    if ($env:ProgramFiles) {
        $candidates.Add((Join-Path $env:ProgramFiles "Zen Browser\zen.exe"))
    }
    if ($env:LOCALAPPDATA) {
        $candidates.Add((Join-Path $env:LOCALAPPDATA "Programs\Zen Browser\zen.exe"))
        $candidates.Add((Join-Path $env:LOCALAPPDATA "Zen Browser\zen.exe"))
    }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path $candidate -PathType Leaf)) {
            return $candidate
        }
    }
    return $null
}

Write-Host "Pulse Monitor — проверка и настройка окружения" -ForegroundColor Green
Write-Host "Папка приложения: $AppRoot"

# 1. Node.js
Write-Step "1/4. Проверка Node.js (>= 22.13 / v24)"
$nodeInfo = Find-NodeExe
if ($null -eq $nodeInfo) {
    if ($CheckOnly) {
        Write-Host "[!] Node.js >= 22.13 не найден (будет установлен при запуске setup.cmd)." -ForegroundColor Yellow
    } else {
        $winget = Get-Command winget -ErrorAction SilentlyContinue
        $installedViaWinget = $false
        if ($winget) {
            Write-Host "Устанавливаю Node.js LTS через winget..."
            & $winget.Source install --id OpenJS.NodeJS.LTS --exact --accept-source-agreements --accept-package-agreements
            if ($LASTEXITCODE -eq 0) {
                Refresh-ProcessPath
                $nodeInfo = Find-NodeExe
                if ($null -ne $nodeInfo) {
                    $installedViaWinget = $true
                }
            }
        }
        if (-not $installedViaWinget) {
            Install-NodePortable
            $nodeInfo = Find-NodeExe
        }
        if ($null -eq $nodeInfo) {
            throw "Не удалось установить Node.js >= 22.13. Поставьте Node 24 LTS вручную: https://nodejs.org/"
        }
    }
}
if ($null -ne $nodeInfo) {
    Write-Host "[OK] Node.js v$($nodeInfo.Version) ($($nodeInfo.Exe))" -ForegroundColor Green
}

# 2. Zen Browser
Write-Step "2/4. Проверка Zen Browser"
$envFilePath = Join-Path $AppRoot ".env"
$zenExe = Find-ZenExe -EnvPath $envFilePath
if (-not $zenExe) {
    if ($CheckOnly) {
        Write-Host "[!] Zen Browser не найден (будет установлен при запуске setup.cmd)." -ForegroundColor Yellow
    } else {
        $winget = Get-Command winget -ErrorAction SilentlyContinue
        if ($winget) {
            Write-Host "Устанавливаю Zen Browser через winget..."
            & $winget.Source install --id Zen-Team.Zen-Browser --exact --accept-source-agreements --accept-package-agreements
            if ($LASTEXITCODE -eq 0) {
                Refresh-ProcessPath
                $zenExe = Find-ZenExe -EnvPath $envFilePath
            }
        }
        if (-not $zenExe) {
            Write-Host "Скачиваю установщик Zen Browser с GitHub Releases..." -ForegroundColor Yellow
            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
            $zenInstaller = Join-Path $env:TEMP "zen.installer.exe"
            try {
                Invoke-WebRequest -Uri "https://github.com/zen-browser/desktop/releases/latest/download/zen.installer.exe" -OutFile $zenInstaller -UseBasicParsing
                Write-Host "Запускаю установщик Zen Browser..."
                Start-Process -FilePath $zenInstaller -Wait
            } finally {
                if (Test-Path $zenInstaller) {
                    Remove-Item -Path $zenInstaller -Force -ErrorAction SilentlyContinue
                }
            }
            Refresh-ProcessPath
            $zenExe = Find-ZenExe -EnvPath $envFilePath
        }
        if (-not $zenExe) {
            Write-Host "[!] Zen Browser установлен в нестандартную папку или установка отменена — при необходимости укажите ZEN_PATH в .env." -ForegroundColor Yellow
        }
    }
}
if ($zenExe) {
    Write-Host "[OK] Zen Browser: $zenExe" -ForegroundColor Green
}

# 3. Runtime npm dependencies
Write-Step "3/4. Проверка runtime-зависимостей (sharp и др.)"
$sharpDir = Join-Path $AppRoot "node_modules\sharp"
$hasSharp = Test-Path $sharpDir
if ($ForceDeps -or -not $hasSharp) {
    if ($CheckOnly) {
        Write-Host "[!] Зависимости node_modules не установлены (установятся автоматически)." -ForegroundColor Yellow
    } else {
        $npmCmd = Find-NpmCmd -NodeExe ($nodeInfo.Exe)
        if (-not $npmCmd) {
            throw "Не найден npm.cmd для установки зависимостей."
        }
        Write-Host "Устанавливаю runtime-зависимости (npm ci --omit=dev)..."
        Push-Location $AppRoot
        try {
            & $npmCmd ci --omit=dev --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) {
                throw "npm ci завершился с кодом $LASTEXITCODE"
            }
        } finally {
            Pop-Location
        }
        $hasSharp = Test-Path $sharpDir
    }
}
if ($hasSharp) {
    Write-Host "[OK] Зависимости установлены ($sharpDir)" -ForegroundColor Green
}

# 4. .env Wizard
Write-Step "4/4. Настройка .env"
$needEnvWizard = (-not (Test-Path $envFilePath)) -or $Reconfigure
if ($needEnvWizard) {
    if ($CheckOnly) {
        Write-Host "[!] Файл .env ещё не создан (создастся при первом запуске setup.cmd или start-bot.cmd)." -ForegroundColor Yellow
    } elseif ($NonInteractive) {
        Copy-Item -Path (Join-Path $AppRoot ".env.example") -Destination $envFilePath -Force
        Write-Host "[OK] Создан .env из .env.example (режим -NonInteractive)." -ForegroundColor Yellow
    } else {
        Write-Host "Мастер первичной настройки .env (Enter — оставить значение по умолчанию):"
        $tokenPrompt = "1) Токен Telegram-бота от @BotFather"
        $botToken = ""
        while ($true) {
            $rawToken = Read-Host $tokenPrompt
            $trimmedToken = ""
            if ($null -ne $rawToken) { $trimmedToken = $rawToken.Trim() }
            if (-not $trimmedToken -or $trimmedToken -match "^\d+:[A-Za-z0-9_-]{20,}$") {
                $botToken = $trimmedToken
                break
            }
            Write-Host "Формат токена выглядит необычно (обычно 123456789:ABC...). Повторите ввод или нажмите Enter чтобы заполнить позже." -ForegroundColor Yellow
        }

        $brandRaw = Read-Host "2) Имя бота в Telegram [по умолчанию: Pulse]"
        $brandName = "Pulse"
        if ($brandRaw -and $brandRaw.Trim()) {
            $brandName = $brandRaw.Trim()
        }

        $proxyRaw = Read-Host "3) Прокси через запятую (пример: socks5://user:pass@ip:port, можно оставить пустым)"
        $proxyUrls = ""
        if ($proxyRaw -and $proxyRaw.Trim()) {
            $proxyUrls = $proxyRaw.Trim()
        }

        $tgRouteRaw = Read-Host "4) Маршрут Telegram API (auto = напрямую с фолбэком на прокси, proxy = через прокси) [auto]"
        $tgRoute = "auto"
        if ($tgRouteRaw -and $tgRouteRaw.Trim()) {
            $tgRoute = $tgRouteRaw.Trim()
        }

        $envLines = @(
            "# Generated by setup.cmd",
            "LOCAL_DB_PATH=data/platform.sqlite3",
            "ZEN_PATH=",
            "TELEGRAM_BOT_TOKEN=$botToken",
            "BOT_BRAND_NAME=$brandName",
            "START_VIDEO_PATH=assets/start.mp4",
            "PROXY_URLS=$proxyUrls",
            "TELEGRAM_PROXY_URL=$tgRoute",
            "MAX_DETAILS_PER_POLL=",
            "POLL_INTERVAL_SEC=",
            "LOG_DIR=logs",
            "LOG_RETENTION_DAYS=14"
        )
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($envFilePath, ($envLines -join "`r`n") + "`r`n", $utf8NoBom)
        Write-Host "[OK] Файл .env сохранён (UTF-8 без BOM): $envFilePath" -ForegroundColor Green
    }
} else {
    Write-Host "[OK] Найден существующий .env: $envFilePath (для перенастройки запустите setup.cmd -Reconfigure)" -ForegroundColor Green
}

Write-Step "Итог проверки"
$nodeState = if ($null -ne $nodeInfo) { "OK (v$($nodeInfo.Version))" } else { "ОТСУТСТВУЕТ" }
$zenState = if ($zenExe) { "OK ($zenExe)" } else { "НЕ НАЙДЕН" }
$depsState = if ($hasSharp) { "OK" } else { "ОТСУТСТВУЮТ" }
$envState = if (Test-Path $envFilePath) { "OK" } else { "НЕ СОЗДАН" }

Write-Host "Node.js     : $nodeState"
Write-Host "Zen Browser : $zenState"
Write-Host "node_modules: $depsState"
Write-Host ".env        : $envState"
Write-Host ""
if (-not $CheckOnly) {
    Write-Host "Готово! Для запуска бота нажмите дважды на start-bot.cmd." -ForegroundColor Green
}
