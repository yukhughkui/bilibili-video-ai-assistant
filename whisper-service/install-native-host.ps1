# 一次性安装 Edge 本地启动助手（写入 HKCU，无需管理员）。
# 安装后，扩展在本地服务离线时可自动拉起服务；仍保留手动双击启动方式。

$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$nativeDir = Join-Path $here 'native-host'
$source = Join-Path $nativeDir 'VsaWhisperHost.cs'
$exe = Join-Path $nativeDir 'VsaWhisperHost.exe'
$manifest = Join-Path $nativeDir 'com.vsa.whisper_launcher.json'
$hostName = 'com.vsa.whisper_launcher'
$extensionId = 'fbclhbloijghkapdkdehkkhnegjabffi'
$startScript = Join-Path $here 'start.ps1'

# 未打包扩展的 ID 由安装路径推导（Windows 为路径的 UTF-16LE 字节取 SHA256 前 16 字节）。
# 同时写入用户给的 ID 与推导 ID，避免因 ID 抄写偏差导致 native messaging 被拒绝。
$extRoot = Split-Path -Parent $here
$derivedId = ''
try {
  $sha = [Security.Cryptography.SHA256]::Create()
  $hash = $sha.ComputeHash([Text.Encoding]::Unicode.GetBytes($extRoot))
  $hex = -join ($hash[0..15] | ForEach-Object { $_.ToString('x2') })
  $derivedId = -join ($hex.ToCharArray() | ForEach-Object { [char](97 + [Convert]::ToInt32($_, 16)) })
} catch {
  $derivedId = ''
}
$origins = @("chrome-extension://$extensionId/")
if ($derivedId -and $derivedId -ne $extensionId) {
  $origins += "chrome-extension://$derivedId/"
}

Write-Host '==> 安装 Edge 本地启动助手' -ForegroundColor Cyan

if (-not (Test-Path $source)) {
  throw "缺少源文件：$source"
}
if (-not (Test-Path $startScript)) {
  throw "缺少 start.ps1：$startScript"
}

$cscCandidates = @(
  (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
  (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
)
$csc = $cscCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $csc) {
  throw '未找到 .NET Framework 4 的 csc.exe，无法编译启动助手。请确认 Windows 已安装 .NET Framework 4.x。'
}

Write-Host "==> 编译启动器：$exe"
& $csc /nologo /target:exe /optimize+ /codepage:65001 "/out:$exe" "$source"
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $exe)) {
  throw '编译失败，请查看上面的 csc 输出。'
}

$manifestData = [ordered]@{
  name = $hostName
  description = 'B站视频 AI 助手 · 本地 Whisper 启动器'
  path = $exe
  type = 'stdio'
  allowed_origins = $origins
}
$json = $manifestData | ConvertTo-Json -Depth 5
[IO.File]::WriteAllText($manifest, $json, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "==> 已写入清单：$manifest"
if ($derivedId) {
  Write-Host "==> 扩展 ID（由安装路径推导）：$derivedId"
}

$regPath = "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$hostName"
New-Item -Path $regPath -Force | Out-Null
Set-Item -Path $regPath -Value $manifest
$registered = (Get-Item -Path $regPath).GetValue('')
if ($registered -ne $manifest) {
  throw '注册表写入失败，请确认当前用户有 HKCU 写入权限。'
}

Write-Host ''
Write-Host '安装完成（无需管理员）。' -ForegroundColor Green
Write-Host "  注册表：$regPath"
Write-Host "  启动器：$exe"
Write-Host "  启动服务：$startScript"
Write-Host ''
Write-Host '接下来：'
Write-Host '  1. 打开 edge://extensions，重新加载扩展（版本 1.0.6）。'
Write-Host '  2. 刷新 B 站页面。之后点「语音转写」时，若本地服务离线会自动拉起。'
Write-Host '  3. 仍可手动双击上方的 启动语音转写.cmd 作为兜底。'
