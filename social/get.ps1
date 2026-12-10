# Installs the ready-built Social SDK bridge on Windows from GitHub Releases, so the Discord
# card stays up with the Discord app closed. No SDK download or Discord developer app needed.
#
#   irm https://raw.githubusercontent.com/jrnobita/claude-code-discord-status/main/social/get.ps1 | iex
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/jrnobita/claude-code-discord-status/main/social/get.ps1))) -Uninstall
param([switch]$Uninstall)
$ErrorActionPreference = 'Stop'

$Repo    = 'jrnobita/claude-code-discord-status'
$Dir     = Join-Path $env:USERPROFILE '.claude-presence'
$Dest    = Join-Path $Dir 'social'
$Exe     = Join-Path $Dest 'claude-presence-social.exe'
$Config  = Join-Path $Dir 'config.json'
$RunKey  = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$RunName = 'ClaudePresenceSocial'

function Say($m) { Write-Host "> $m" -ForegroundColor Magenta }
function Die($m) { throw "x $m" }  # not exit: under irm | iex that would close the window

# Set or remove discordRpc in the daemon config
function Set-DiscordRpc($value) {
  New-Item -ItemType Directory -Force -Path $Dir | Out-Null
  $c = [ordered]@{}
  if (Test-Path $Config) {
    try {
      $json = Get-Content $Config -Raw | ConvertFrom-Json
      foreach ($p in $json.PSObject.Properties) { $c[$p.Name] = $p.Value }
    } catch {}
  }
  if ($null -eq $value) { $c.Remove('discordRpc') } else { $c['discordRpc'] = $value }
  # UTF-8 without a BOM, so Node's JSON.parse reads it
  [IO.File]::WriteAllText($Config, ($c | ConvertTo-Json -Depth 10) + "`n")
}

function Stop-Bridge {
  Get-Process claude-presence-social -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-Sleep -Milliseconds 500
}

function Restart-Daemon {
  if (Get-Command claude-presence -ErrorAction SilentlyContinue) {
    claude-presence stop *> $null
    Start-Process -WindowStyle Hidden -FilePath 'cmd.exe' -ArgumentList '/c', 'claude-presence start'
  }
}

if ([Environment]::OSVersion.Version.Major -lt 10) { Die 'Needs Windows 10 or newer.' }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Die 'Node.js not found. Install the daemon first: npm install -g claude-code-discord-status'
}

if ($Uninstall) {
  Say 'Removing the bridge'
  Stop-Bridge
  Remove-ItemProperty -Path $RunKey -Name $RunName -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force $Dest -ErrorAction SilentlyContinue
  Remove-Item -Force (Join-Path $Dir 'social-token.json') -ErrorAction SilentlyContinue
  Set-DiscordRpc $null
  Restart-Daemon
  Say 'Done. The daemon sends the card to the Discord app again.'
  return
}

$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'x64' }
$asset = "claude-presence-social-windows-$arch.zip"
$url = "https://github.com/$Repo/releases/latest/download/$asset"
$tmp = Join-Path ([IO.Path]::GetTempPath()) ("claude-presence-" + [guid]::NewGuid())
New-Item -ItemType Directory -Force -Path $tmp | Out-Null

try {
  Say "Downloading the bridge ($arch)"
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $zip = Join-Path $tmp $asset
  Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip
  Invoke-WebRequest -UseBasicParsing -Uri "$url.sha256" -OutFile "$zip.sha256"
  $expected = ((Get-Content "$zip.sha256" -Raw).Trim() -split '\s+')[0].ToLower()
  $actual = (Get-FileHash -Algorithm SHA256 $zip).Hash.ToLower()
  if ($expected -ne $actual) { Die 'Checksum mismatch. Not installing.' }

  Say "Installing to $Dest"
  Stop-Bridge
  New-Item -ItemType Directory -Force -Path $Dest | Out-Null
  Expand-Archive -Force -Path $zip -DestinationPath $Dest
  Get-ChildItem $Dest | Unblock-File
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}

Set-DiscordRpc $false

# Start at login, and now
Set-ItemProperty -Path $RunKey -Name $RunName -Value "`"$Exe`""
Start-Process -FilePath $Exe -WorkingDirectory $Dest
Restart-Daemon

if (Test-Path (Join-Path $Dir 'social-token.json')) {
  Say "Installed. You're already authorized, so the card is back in a few seconds."
} else {
  Say 'Installed. Discord will ask you once to connect "Claude Code": click Authorize'
  Say '(it opens in the Discord app, or in your browser if Discord is closed).'
}
Say "Log: $Dir\social.log"
