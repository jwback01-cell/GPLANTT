# GPLAN 중계 PC 설치 / 업데이트
# 사용법 (새 PC의 PowerShell 에 한 줄 붙여넣기):
#   irm https://raw.githubusercontent.com/jwback01-cell/GPLANTT/main/setup-relay.ps1 | iex
#
# 하는 일
#  1) Node.js 확인 (없으면 winget 으로 설치)
#  2) GPLAN 파일을 %USERPROFILE%\GPLANTT 에 내려받기 (이미 있으면 최신으로 덮어쓰기, 중계 토큰은 유지)
#  3) cloudflared.exe (Cloudflare 터널) 내려받기 + 서명 확인
#  4) 윈도우 시작 시 자동 실행 등록 → 로컬 서버 실행 → http://localhost:8000 열기
# 이 PC 의 공인 IP 가 플레이오토(·쿠팡) 허용 IP 목록에 있어야 중계 PC 로 등록됩니다.

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$ProgressPreference = 'SilentlyContinue'
function Say($m, $c = 'Gray') { Write-Host $m -ForegroundColor $c }

$Dir = Join-Path $env:USERPROFILE 'GPLANTT'
Say "`n=== GPLAN 중계 PC 설치 ===" 'Cyan'
Say "설치 위치: $Dir"

if (Test-Path (Join-Path $Dir '.git')) {
  Say "이 폴더는 git 저장소(개발용 PC)입니다. 이 PC에서는 설치 스크립트를 쓰지 말고 git pull 로 업데이트하세요." 'Yellow'
  return
}

# 1) Node.js
function Find-Node {
  $c = Get-Command node -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  $p = Join-Path $env:ProgramFiles 'nodejs\node.exe'
  if (Test-Path $p) { return $p }
  return $null
}
$node = Find-Node
if (-not $node) {
  Say "Node.js 가 없어 설치합니다 (winget)..." 'Yellow'
  try { winget install --id OpenJS.NodeJS.LTS -e --silent --accept-source-agreements --accept-package-agreements | Out-Host } catch {}
  $node = Find-Node
  if (-not $node) {
    Say "Node.js 자동 설치에 실패했습니다. https://nodejs.org 에서 LTS 버전을 설치한 뒤 이 명령을 다시 실행하세요." 'Red'
    return
  }
}
Say ("Node.js: " + (& $node -v)) 'Green'

# 기존 서버가 켜져 있으면 끄기 (파일 교체를 위해)
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*local-server.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Get-Process cloudflared -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$Dir*" } | Stop-Process -Force

# 2) GPLAN 파일
$tmp = Join-Path $env:TEMP ('gplan-setup-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  Say "GPLAN 파일 내려받는 중..."
  $zip = Join-Path $tmp 'gplan.zip'
  Invoke-WebRequest -UseBasicParsing 'https://codeload.github.com/jwback01-cell/GPLANTT/zip/refs/heads/main' -OutFile $zip
  Expand-Archive -Path $zip -DestinationPath $tmp -Force
  $src = Get-ChildItem $tmp -Directory | Select-Object -First 1
  New-Item -ItemType Directory -Path $Dir -Force | Out-Null
  Copy-Item -Path (Join-Path $src.FullName '*') -Destination $Dir -Recurse -Force
} finally { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue }
if (-not (Test-Path (Join-Path $Dir 'local-server.mjs'))) { Say "local-server.mjs 가 없습니다. 설치 실패." 'Red'; return }
Say "GPLAN 파일 준비 완료" 'Green'

# 3) cloudflared
$cf = Join-Path $Dir 'cloudflared.exe'
Say "cloudflared 내려받는 중..."
Invoke-WebRequest -UseBasicParsing 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile $cf
$sig = Get-AuthenticodeSignature $cf
if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'Cloudflare') {
  Remove-Item $cf -Force
  Say "cloudflared 서명 확인 실패 — 삭제했습니다. 다시 실행해 보세요." 'Red'; return
}
Say "cloudflared 준비 완료 (Cloudflare 서명 확인)" 'Green'

# 메일 등 일부 기능용 패키지 (실패해도 중계에는 영향 없음)
$npm = Join-Path (Split-Path $node) 'npm.cmd'
if (Test-Path $npm) { Push-Location $Dir; try { & $npm install --omit=dev --no-audit --no-fund --loglevel=error | Out-Null } catch {} ; Pop-Location }

# 4) 자동 실행 등록 + 실행
$vbs = Join-Path $Dir 'start-hidden.vbs'
$startup = [Environment]::GetFolderPath('Startup')
$ws = New-Object -ComObject WScript.Shell
$lnk = $ws.CreateShortcut((Join-Path $startup '지플랜 로컬서버.lnk'))
$lnk.TargetPath = 'wscript.exe'
$lnk.Arguments = '"' + $vbs + '"'
$lnk.WorkingDirectory = $Dir
$lnk.Save()
Say "윈도우 시작 시 자동 실행 등록 완료" 'Green'

Start-Process wscript.exe -ArgumentList ('"' + $vbs + '"') -WorkingDirectory $Dir
$info = $null
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Seconds 2
  try { $info = Invoke-RestMethod 'http://localhost:8000/api/relay-info' -TimeoutSec 3 } catch {}
  if ($info -and $info.url) { break }
}
if ($info) {
  Say ("이 PC 공인 IP: " + $info.ip) 'Cyan'
  if ($info.url) { Say "중계 터널 연결됨" 'Green' } else { Say ("중계 터널 연결 대기 중 (" + $info.status + " " + $info.error + ")") 'Yellow' }
} else { Say "로컬 서버 응답이 없습니다. 잠시 후 http://localhost:8000 을 직접 열어 보세요." 'Yellow' }

Start-Process 'http://localhost:8000'
Say "`n완료! 열린 GPLAN 에 로그인하면 1분 안에 이 PC가 중계 PC로 등록됩니다." 'Cyan'
Say "※ 이 PC 공인 IP가 플레이오토 허용 IP에 없으면 등록되지 않고 안내창이 뜹니다." 'Yellow'
