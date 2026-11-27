# 启动本地 Whisper 转写服务（仅监听 127.0.0.1:8765）。
# 推荐直接双击同目录的「启动语音转写.cmd」；首次使用请先运行 setup.ps1。
# 运行目录优先级：-HomeDir 参数 > WHISPER_HOME 环境变量 > config.local.ps1 > whisper-service\runtime

param(
  [string]$HomeDir = ''
)

$ErrorActionPreference = 'Stop'

if (-not $HomeDir) {
  if ($env:WHISPER_HOME) {
    $HomeDir = $env:WHISPER_HOME
  } elseif (Test-Path (Join-Path $PSScriptRoot 'config.local.ps1')) {
    . (Join-Path $PSScriptRoot 'config.local.ps1')
    if ($WhisperHome) { $HomeDir = $WhisperHome }
  }
}
if (-not $HomeDir) { $HomeDir = Join-Path $PSScriptRoot 'runtime' }
$HomeDir = [IO.Path]::GetFullPath([string]$HomeDir)

$Python = Join-Path $HomeDir 'venv\python.exe'
$Server = Join-Path $PSScriptRoot 'server.py'

if (-not (Test-Path $Python)) {
  Write-Host '还没有准备好运行环境，请先运行同目录的 setup.ps1。' -ForegroundColor Yellow
  exit 1
}
if (-not (Test-Path $Server)) {
  Write-Host "找不到 server.py：$Server" -ForegroundColor Red
  exit 1
}

$env:WHISPER_HOME = $HomeDir
Write-Host '本地 Whisper 服务启动中，首次识别会加载模型（数秒）。按 Ctrl+C 退出。' -ForegroundColor Cyan
& $Python -u $Server
exit $LASTEXITCODE
