# 卸载 Edge 本地启动助手：只移除 HKCU 注册表项。
# 加 -RemoveFiles 可一并删除编译生成的 exe 与 manifest。

param(
  [switch]$RemoveFiles
)

$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$nativeDir = Join-Path $here 'native-host'
$exe = Join-Path $nativeDir 'VsaWhisperHost.exe'
$manifest = Join-Path $nativeDir 'com.vsa.whisper_launcher.json'
$hostName = 'com.vsa.whisper_launcher'

$regPath = "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$hostName"
if (Test-Path $regPath) {
  Remove-Item -Path $regPath -Force
  Write-Host '已移除 Edge 本地启动助手注册。' -ForegroundColor Green
} else {
  Write-Host '没有找到已安装的启动助手注册，可能尚未安装。'
}

if ($RemoveFiles) {
  Remove-Item $exe, $manifest -Force -ErrorAction SilentlyContinue
  Write-Host '已删除编译产物。'
}

Write-Host '手动启动方式不受影响：double-click 启动语音转写.cmd 即可。'
