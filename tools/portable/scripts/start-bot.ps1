$ErrorActionPreference = "Stop"
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$AppRoot = Split-Path -Parent $PSScriptRoot

function Find-ValidNode {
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
        if (-not $candidate -or -not (Test-Path $candidate)) { continue }
        try {
            $raw = & $candidate -v 2>$null
            if ($raw -and ([Version]($raw.Trim().TrimStart("v")) -ge [Version]"22.13.0")) {
                return $candidate
            }
        } catch {
            continue
        }
    }
    return $null
}

$nodeExe = Find-ValidNode
$hasSharp = Test-Path (Join-Path $AppRoot "node_modules\sharp")
$hasEnv = Test-Path (Join-Path $AppRoot ".env")

if (-not $nodeExe -or -not $hasSharp -or -not $hasEnv) {
    Write-Host "Первый запуск или не хватает зависимостей — запускаю мастер установки..." -ForegroundColor Cyan
    & (Join-Path $PSScriptRoot "setup.ps1") -NoPause
    if ($LASTEXITCODE -ne 0) {
        Write-Host ""
        Write-Host "[!] Установка завершилась с ошибкой (код $LASTEXITCODE)." -ForegroundColor Red
        Read-Host "Нажмите Enter чтобы закрыть окно"
        exit $LASTEXITCODE
    }
    $nodeExe = Find-ValidNode
}

if (-not $nodeExe) {
    Write-Host "[!] Не найден Node.js >= 22.13. Запустите setup.cmd вручную." -ForegroundColor Red
    Read-Host "Нажмите Enter чтобы закрыть окно"
    exit 1
}

Push-Location $AppRoot
try {
    & $nodeExe --env-file-if-exists=.env dist/cli.js local
    $exitCode = $LASTEXITCODE
} finally {
    Pop-Location
}

if ($exitCode -ne 0) {
    Write-Host ""
    Write-Host "[!] Бот остановился с кодом ошибки $exitCode. Подробности смотрите в папке logs\." -ForegroundColor Red
    Read-Host "Нажмите Enter чтобы закрыть окно"
    exit $exitCode
}
