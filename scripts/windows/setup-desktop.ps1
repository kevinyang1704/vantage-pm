# Vantage desktop app setup for Windows (called by setup-desktop.bat).
#
# Checks each prerequisite, installs only what is missing (winget, optionally
# from a company source), installs the locked JavaScript dependencies, then
# builds and starts the app with `npm run tauri:dev`. Safe to run again: it
# skips anything already present. Nothing here touches collaboration services.

param(
    [switch]$NoInstall,
    [switch]$NoLaunch,
    [string]$WingetSource = ''
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location $repo

$NodeVersion = (Get-Content (Join-Path $repo '.nvmrc') -Raw).Trim()   # e.g. 24.18.0
$NodeMajor = $NodeVersion.Split('.')[0]

function Say($text) { Write-Host "`n== $text" -ForegroundColor Cyan }
function Ok($text) { Write-Host "   OK  $text" -ForegroundColor Green }
function Todo($text) { Write-Host "   --  $text" -ForegroundColor Yellow }

function Refresh-Path {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = "$machine;$user;$env:USERPROFILE\.cargo\bin"
}

function Have($command) { [bool](Get-Command $command -ErrorAction SilentlyContinue) }

function Install-Package($id, $label, [string[]]$extra = @()) {
    if ($NoInstall) { throw "$label is missing. Install it (or run without -NoInstall)." }
    if (-not (Have 'winget')) {
        throw "$label is missing and winget is not available. Ask IT to install $label (winget id: $id), then run this again."
    }
    Write-Host "   ..  installing $label ($id)"
    $wingetArgs = @('install', '--id', $id, '--exact', '--accept-package-agreements', '--accept-source-agreements', '--silent') + $extra
    if ($WingetSource) { $wingetArgs += @('--source', $WingetSource) }
    & winget @wingetArgs
    if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne -1978335189) {   # -1978335189: already installed
        throw "Installing $label failed (winget exit $LASTEXITCODE). Ask IT to install $label (winget id: $id)."
    }
    Refresh-Path
}

function Find-VcTools {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (-not (Test-Path $vswhere)) { return $null }
    $path = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if ($path) { return $path } else { return $null }
}

function Have-WebView2 {
    $key = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    foreach ($root in @("HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\$key",
                        "HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\$key",
                        "HKCU:\Software\Microsoft\EdgeUpdate\Clients\$key")) {
        $pv = (Get-ItemProperty -Path $root -Name pv -ErrorAction SilentlyContinue).pv
        if ($pv -and $pv -ne '0.0.0.0') { return $true }
    }
    return $false
}

Refresh-Path
Write-Host "Vantage desktop setup  (repo: $repo)"

Say 'Git'
if (Have 'git') { Ok (git --version) } else { Install-Package 'Git.Git' 'Git'; Ok (git --version) }

Say "Node.js $NodeMajor (repo pins $NodeVersion)"
$nodeOk = (Have 'node') -and ((node --version) -match "^v$NodeMajor\.")
if ($nodeOk) { Ok "node $(node --version), npm $(npm --version)" }
else {
    Install-Package 'OpenJS.NodeJS.LTS' "Node.js $NodeMajor"
    if (-not ((Have 'node') -and ((node --version) -match "^v$NodeMajor\."))) {
        throw "Node.js $NodeMajor is required but $(if (Have 'node') { node --version } else { 'none' }) is on PATH. Install Node.js $NodeVersion, then run this again."
    }
    Ok "node $(node --version)"
}

Say 'Visual Studio Build Tools (C++), needed by Rust on Windows'
$vc = Find-VcTools
if ($vc) { Ok "C++ build tools at $vc" }
else {
    Install-Package 'Microsoft.VisualStudio.2022.BuildTools' 'Visual Studio Build Tools (C++)' `
        @('--override', '--quiet --wait --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended')
    $vc = Find-VcTools
    if (-not $vc) { throw 'The C++ build tools are still not found. Ask IT to install "Visual Studio Build Tools" with the "Desktop development with C++" workload.' }
    Ok "C++ build tools at $vc"
}

Say 'Rust (version pinned in src-tauri/rust-toolchain.toml)'
if (-not (Have 'rustup')) { Install-Package 'Rustlang.Rustup' 'Rust (rustup)' }
if (-not (Have 'rustup')) { throw 'rustup is still not on PATH. Open a new terminal and run setup-desktop.bat again.' }
Push-Location (Join-Path $repo 'src-tauri')
try {
    $toolchain = ((Get-Content 'rust-toolchain.toml') -match 'channel' -replace '.*"(.+)".*', '$1')
    & rustup toolchain install $toolchain --profile minimal --no-self-update | Out-Host
    Ok (rustc --version)
} finally { Pop-Location }

Say 'WebView2 runtime (draws the app window)'
if (Have-WebView2) { Ok 'installed' } else { Install-Package 'Microsoft.EdgeWebView2Runtime' 'WebView2 runtime'; Ok 'installed' }

Say 'JavaScript dependencies (locked versions, no install scripts)'
$stamp = Join-Path $repo 'node_modules\.package-lock.json'
$lock = Join-Path $repo 'package-lock.json'
if ((Test-Path $stamp) -and ((Get-Item $stamp).LastWriteTime -ge (Get-Item $lock).LastWriteTime)) {
    Ok 'up to date'
} else {
    & npm ci --ignore-scripts --no-fund --no-audit
    if ($LASTEXITCODE -ne 0) { throw 'npm ci failed. If your network blocks the npm registry, ask IT for the company registry (npm config set registry ...).' }
    Ok 'installed'
}

if ($NoLaunch) {
    Say 'Ready. Start the app any time with start-desktop.bat.'
    exit 0
}

Say 'Building and starting Vantage (first build takes 5-10 minutes)'
Write-Host '   The app opens in its own window. Close it, or press Ctrl+C here, to stop.'
Write-Host '   If Windows says the program is blocked by your organization, your company'
Write-Host '   does not allow apps you build yourself; use the Docker browser version'
Write-Host '   instead (docs/run-locally-with-docker.md).'
& npm run tauri:dev
exit $LASTEXITCODE
