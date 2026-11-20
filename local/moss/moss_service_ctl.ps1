param(
  [ValidateSet('start', 'stop', 'status', 'restart')]
  [string]$Action = 'status',
  [ValidateSet('4bit', '8bit', 'bf16')]
  [string]$Quant = '4bit',
  [int]$Port = 8011
)

# Управление локальным сервисом MOSS-Audio (D-175).
#
# СЕРВИС ЖИВЁТ НА МАШИНЕ ВЛАДЕЛЬЦА: модель грузится один раз и держится в
# VRAM. Он переживает сессию агента (процесс отсоединён) и не жжёт токены.
#
# КВАНТИЗАЦИЯ. Параметр -Quant переключает точность весов: 4bit (базовая,
# всё в VRAM), 8bit (веса ~4 ГБ, тоже в VRAM), bf16 (веса ~8 ГБ — в 8 ГБ
# VRAM не влезают, часть слоёв уезжает на CPU). Сравнение качества и
# скорости — в отчёте E-056.
#
# ПРИМЕРЫ.
#   powershell -ExecutionPolicy Bypass -File local/moss/moss_service_ctl.ps1 -Action start
#   powershell -ExecutionPolicy Bypass -File local/moss/moss_service_ctl.ps1 -Action restart -Quant 8bit

$ErrorActionPreference = 'Stop'
$Root = 'D:\AI-Models\moss-audio-4b'
$Py = Join-Path $Root 'venv\Scripts\python.exe'
$Svc = Join-Path $PSScriptRoot 'moss_service.py'
# Копия сервиса на ASCII-пути. ПРИЧИНА: каталог проекта содержит кириллицу,
# а Windows передаёт аргументы командной строки в кодировке консоли —
# Python получал путь в cp1251 и не находил файл («can't open file
# 'F:\Р“Р•Р...'»). Копия в D:\ решает это; исходник остаётся в репозитории.
$SvcRun = Join-Path $Root 'moss_service_quant.py'
$Out = Join-Path $Root "service-$Quant.log"
$Err = Join-Path $Root "service-$Quant.err.log"
$Health = "http://127.0.0.1:$Port/health"

if (-not (Test-Path $Py)) { Write-Output "python не найден: $Py"; exit 1 }
if (-not (Test-Path $Svc)) { Write-Output "сервис не найден: $Svc"; exit 1 }
Copy-Item $Svc $SvcRun -Force

function Get-Listener {
  Get-CimInstance Win32_Process -Filter "Name='python.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*moss_service*.py*" } |
    Select-Object -ExpandProperty ProcessId
}

# Какая квантизация реально работает прямо сейчас. Нужна, чтобы не выдать
# «переключились на bf16», когда на порту продолжает жить 8-бит сервис.
function Get-LiveQuant {
  try {
    $h = Invoke-RestMethod -Uri $Health -TimeoutSec 5
    if ($h.status -eq 'ready') { return $h.quant }
  } catch {}
  return $null
}

function Stop-Service {
  $pids = Get-Listener
  if (-not $pids) { Write-Output 'service: not running'; return }
  try { Invoke-RestMethod -Uri "$Health/shutdown" -Method Post -TimeoutSec 15 | Out-Null } catch {}
  Start-Sleep -Seconds 3
  foreach ($id in (Get-Listener)) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
  Write-Output "service: stopped (pids: $($pids -join ', '))"
}

function Start-Service {
  $pids = Get-Listener
  if ($pids) {
    $live = Get-LiveQuant
    Write-Output "service: already running (pid $($pids -join ', '), quant $live)"
    if ($live -and $live -ne $Quant) {
      Write-Output "ВНИМАНИЕ: живая конфигурация — $live, а запрошена $Quant. Сначала -Action stop, потом -Action start."
    }
    return
  }
  Clear-Content $Out -ErrorAction SilentlyContinue
  Clear-Content $Err -ErrorAction SilentlyContinue
  $p = Start-Process -FilePath $Py -ArgumentList $SvcRun, '--port', $Port, '--host', '127.0.0.1', '--quant', $Quant `
        -RedirectStandardOutput $Out -RedirectStandardError $Err -WindowStyle Hidden -PassThru
  Write-Output "service: starting ($Quant, pid $($p.Id)), model load ..."
  for ($i = 0; $i -lt 180; $i++) {
    Start-Sleep -Seconds 2
    try {
      $h = Invoke-RestMethod -Uri $Health -TimeoutSec 5
      if ($h.status -eq 'ready') {
        # Квантизация в ответе обязана совпасть с запрошенной: иначе на порту
        # отвечает чужой процесс, а мы бы записали это в отчёт как замер.
        if ($h.quant -ne $Quant) {
          Write-Output "service: WRONG QUANT on port — живой $($h.quant), запрошен $Quant"
          return
        }
        Write-Output ("service: ready on http://127.0.0.1:{0} | quant {1} | VRAM {2} MB | load {3}s" -f $Port, $h.quant, $h.vram_alloc_mb, $h.model_load_s)
        return
      }
    } catch {}
  }
  Write-Output "service: NOT ready, see $Err"
}

switch ($Action) {
  'start'   { Start-Service }
  'stop'    { Stop-Service }
  'restart' { Stop-Service; Start-Service }
  'status'  {
    try {
      $h = Invoke-RestMethod -Uri $Health -TimeoutSec 5
      $h | ConvertTo-Json -Depth 4
    } catch {
      Write-Output "service: not responding ($($_.Exception.Message))"
    }
  }
}
