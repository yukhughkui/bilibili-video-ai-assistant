# 一次性的本地 Whisper 环境准备：
# 1. 在运行目录创建 Python 3.11 环境（默认 whisper-service\runtime）
# 2. 安装 faster-whisper + CUDA 运行库 + yt-dlp（YouTube 无字幕转写用）
# 3. 下载 large-v3-turbo 模型（优先 ModelScope，失败再走 HF 镜像）
# 4. 写入 config.json
#
# 运行目录优先级：-HomeDir 参数 > WHISPER_HOME 环境变量 > config.local.ps1 > whisper-service\runtime
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File whisper-service\setup.ps1
#   powershell -ExecutionPolicy Bypass -File whisper-service\setup.ps1 -HomeDir "D:\whisper-runtime"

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

$ModelName  = 'faster-whisper-large-v3-turbo'
$VenvDir    = Join-Path $HomeDir 'venv'
$ModelDir   = Join-Path $HomeDir "models\$ModelName"
$TempDir    = Join-Path $HomeDir 'tmp'
$ConfigPath = Join-Path $HomeDir 'config.json'
$Python     = Join-Path $VenvDir 'python.exe'
$PipMirror  = 'https://pypi.tuna.tsinghua.edu.cn/simple'

# 模型下载源：ModelScope 上与该模型文件一致的镜像仓库
$ModelScopeBase = 'https://modelscope.cn/models/pengzhendong/faster-whisper-large-v3-turbo/resolve/master'
$ModelFiles = @('config.json', 'preprocessor_config.json', 'tokenizer.json', 'vocabulary.json', 'model.bin')

Write-Host "==> 运行目录：$HomeDir"
New-Item -ItemType Directory -Force -Path $HomeDir, (Join-Path $HomeDir 'models'), $TempDir | Out-Null

if (-not (Test-Path $Python)) {
  Write-Host "==> 创建 Python 3.11 环境（conda）..."
  conda create -y -p $VenvDir python=3.11
  if ($LASTEXITCODE -ne 0) {
    Write-Host "==> conda 包缓存可能损坏，清理后重试一次..."
    conda clean -y --packages
    conda create -y -p $VenvDir python=3.11
    if ($LASTEXITCODE -ne 0) { throw 'conda 创建环境失败，请确认已安装 conda。' }
  }
} else {
  Write-Host "==> 复用已有 Python 环境：$VenvDir"
}

Write-Host "==> 安装依赖..."
& $Python -m pip install --upgrade pip -i $PipMirror
& $Python -m pip install -r (Join-Path $PSScriptRoot 'requirements.txt') -i $PipMirror
if ($LASTEXITCODE -ne 0) { throw '依赖安装失败。' }

if (-not (Test-Path (Join-Path $ModelDir 'model.bin'))) {
  Write-Host "==> 下载模型 $ModelName（约 1.5 GB，仅一次）..."
  New-Item -ItemType Directory -Force -Path $ModelDir | Out-Null
  $ok = $true
  foreach ($file in $ModelFiles) {
    Write-Host "    - $file"
    curl.exe -L --fail --retry 5 --retry-delay 2 -sS -o (Join-Path $ModelDir $file) "$ModelScopeBase/$file"
    if ($LASTEXITCODE -ne 0) { $ok = $false; break }
  }

  if (-not $ok) {
    Write-Host "==> ModelScope 下载失败，改用 HuggingFace 镜像..."
    Remove-Item (Join-Path $ModelDir 'model.bin') -Force -ErrorAction SilentlyContinue
    $env:HF_ENDPOINT = 'https://hf-mirror.com'
    & $Python (Join-Path $PSScriptRoot 'download_model.py') 'deepdml/faster-whisper-large-v3-turbo-ct2' $ModelDir
    if ($LASTEXITCODE -ne 0) { throw '模型下载失败，请检查网络。' }
  }

  Get-ChildItem $ModelDir -Force -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -in @('.cache', 'README.md', '.gitattributes', 'configuration.json') } |
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
} else {
  Write-Host "==> 模型已存在：$ModelDir"
}

$config = [ordered]@{
  model_name          = $ModelName
  model_path          = $ModelDir
  device              = 'cuda'
  compute_type        = 'float16'
  temp_dir            = $TempDir
  port                = 8765
  language            = 'zh'
  beam_size           = 5
  idle_unload_seconds = 900
}
$json = $config | ConvertTo-Json -Depth 3
[IO.File]::WriteAllText($ConfigPath, $json, (New-Object System.Text.UTF8Encoding($false)))

Write-Host ""
Write-Host "完成。运行目录：$HomeDir"
Write-Host "启动服务：双击 $PSScriptRoot\启动语音转写.cmd"
Write-Host "如果使用自定义运行目录，请通过 WHISPER_HOME 或 config.local.ps1 让启动脚本指向同一路径。"
