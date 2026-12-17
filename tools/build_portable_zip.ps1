[CmdletBinding()]
param(
    [string]$OutputPath = "",
    [switch]$SkipBuild,
    [switch]$ExcludeStartVideo
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$RepoRoot = Split-Path -Parent $PSScriptRoot
if (-not $OutputPath) {
    $OutputPath = Join-Path $RepoRoot "release\PulseMonitor-portable.zip"
} elseif (-not [System.IO.Path]::IsPathRooted($OutputPath)) {
    $OutputPath = Join-Path $RepoRoot $OutputPath
}

if (-not $SkipBuild) {
    Write-Host "Собираю TypeScript (npm run build)..." -ForegroundColor Cyan
    Push-Location $RepoRoot
    try {
        & npm run build
        if ($LASTEXITCODE -ne 0) {
            throw "npm run build завершился с кодом $LASTEXITCODE"
        }
    } finally {
        Pop-Location
    }
}

$cliPath = Join-Path $RepoRoot "dist\cli.js"
if (-not (Test-Path $cliPath)) {
    throw "Отсутствует собранный $cliPath. Сначала выполните npm run build."
}

$tempBase = Join-Path $env:TEMP ("pulse-pack-" + [Guid]::NewGuid().ToString("N"))
$stageRoot = Join-Path $tempBase "PulseMonitor"

try {
    New-Item -ItemType Directory -Path $stageRoot -Force | Out-Null

    # Core runtime files
    Copy-Item -Path (Join-Path $RepoRoot "dist") -Destination (Join-Path $stageRoot "dist") -Recurse -Force
    Copy-Item -Path (Join-Path $RepoRoot "package.json") -Destination (Join-Path $stageRoot "package.json") -Force
    Copy-Item -Path (Join-Path $RepoRoot "package-lock.json") -Destination (Join-Path $stageRoot "package-lock.json") -Force
    Copy-Item -Path (Join-Path $RepoRoot ".env.example") -Destination (Join-Path $stageRoot ".env.example") -Force

    $migrationsSrc = Join-Path $RepoRoot "db\migrations"
    if (Test-Path $migrationsSrc) {
        $dbDest = Join-Path $stageRoot "db"
        New-Item -ItemType Directory -Path $dbDest -Force | Out-Null
        Copy-Item -Path $migrationsSrc -Destination (Join-Path $dbDest "migrations") -Recurse -Force
    }

    # Optional assets (without leaking user data/logs)
    $assetsSrc = Join-Path $RepoRoot "assets"
    if (Test-Path $assetsSrc) {
        $assetsDest = Join-Path $stageRoot "assets"
        New-Item -ItemType Directory -Path $assetsDest -Force | Out-Null
        $assetsReadme = Join-Path $assetsSrc "README.md"
        if (Test-Path $assetsReadme) {
            Copy-Item -Path $assetsReadme -Destination (Join-Path $assetsDest "README.md") -Force
        }
        $startVideo = Join-Path $assetsSrc "start.mp4"
        if (-not $ExcludeStartVideo -and (Test-Path $startVideo)) {
            Copy-Item -Path $startVideo -Destination (Join-Path $assetsDest "start.mp4") -Force
        }
    }

    # Portable scripts & instructions
    $portableSrc = Join-Path $RepoRoot "tools\portable"
    if (-not (Test-Path $portableSrc)) {
        throw "Не найдена папка $portableSrc"
    }
    Copy-Item -Path (Join-Path $portableSrc "*") -Destination $stageRoot -Recurse -Force

    # Secret and runtime state leakage guard
    $allFiles = Get-ChildItem -Path $stageRoot -Recurse -File -Force
    foreach ($file in $allFiles) {
        $rel = $file.FullName.Substring($stageRoot.Length + 1).Replace("\", "/")
        $lowerRel = $rel.ToLowerInvariant()
        $name = $file.Name.ToLowerInvariant()
        if (
            ($name -eq ".env") -or
            ($name.StartsWith(".env.") -and $name -ne ".env.example") -or
            ($name -like "*.sqlite3*") -or
            ($name -like "*.dat") -or
            ($name -like "*.log") -or
            ($name -like "*.py") -or
            ($lowerRel.StartsWith("data/")) -or
            ($lowerRel.StartsWith("logs/")) -or
            ($lowerRel.StartsWith("node_modules/"))
        ) {
            throw "Обнаружен недопустимый файл в staging-сборке: $rel"
        }
    }

    $outDir = Split-Path -Parent $OutputPath
    if ($outDir -and -not (Test-Path $outDir)) {
        New-Item -ItemType Directory -Path $outDir -Force | Out-Null
    }
    if (Test-Path $OutputPath) {
        Remove-Item -Path $OutputPath -Force
    }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::CreateFromDirectory(
        $stageRoot,
        $OutputPath,
        [System.IO.Compression.CompressionLevel]::Optimal,
        $true
    )

    $zipInfo = Get-Item $OutputPath
    $sizeMb = [Math]::Round($zipInfo.Length / 1MB, 2)
    Write-Host "ZIP-архив успешно собран: $OutputPath ($sizeMb MB, файлов: $($allFiles.Count))" -ForegroundColor Green
} finally {
    if (Test-Path $tempBase) {
        Remove-Item -Path $tempBase -Recurse -Force -ErrorAction SilentlyContinue
    }
}
