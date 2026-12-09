# "설치 없는" 로컬 실행 패키지(RoadLedger-Local)를 만든다 — 개발 PC 에서 실행.
#   powershell -NoProfile -ExecutionPolicy Bypass -File build-package.ps1 -PgZip <postgresql-16.x-windows-x64-binaries.zip>
# 받는 PC 에는 Docker, Node.js, PostgreSQL 설치가 필요 없다(압축을 풀고 start.bat 만 실행).
# 담는 것: node.exe(이 PC 의 것) + PostgreSQL 바이너리(EnterpriseDB 공식 ZIP) + 서버/화면 코드 + 운영용 node_modules + 실행 스크립트
# PgZip 은 https://www.enterprisedb.com/download-postgresql-binaries 의 "Windows x86-64" 16.x ZIP.
param(
    [Parameter(Mandatory = $true)][string]$PgZip,
    [string]$ProjectDir = '',
    [string]$OutDir     = '',
    [string]$Name       = 'RoadLedger-Local',
    [switch]$NoZip
)
$ErrorActionPreference = 'Stop'
# (Mandatory 매개변수와 함께 쓰면 param 기본값 안의 $PSScriptRoot 가 비는 경우가 있어 본문에서 계산한다)
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $ProjectDir) { $ProjectDir = Split-Path -Parent $here }
if (-not $OutDir) { $OutDir = Join-Path $here 'dist' }
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
function Step($m) { Write-Host ""; Write-Host "[$m]" -ForegroundColor Cyan }
function Fail($m) { Write-Host "  실패: $m" -ForegroundColor Red; exit 1 }
function SizeMB($p) { [math]::Round(((Get-ChildItem $p -Recurse -File -Force | Measure-Object Length -Sum).Sum) / 1MB, 0) }

if (-not (Test-Path $PgZip)) { Fail "PostgreSQL ZIP 을 찾을 수 없습니다: $PgZip" }
$stage = Join-Path $OutDir $Name
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Force -Path $stage | Out-Null
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("rl-pg-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null

try {
    Step '1/5 PostgreSQL 바이너리'
    & tar.exe -xf $PgZip -C $tmp 'pgsql/bin' 'pgsql/lib' 'pgsql/share'
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path (Join-Path $tmp 'pgsql\bin\pg_ctl.exe'))) { Fail 'ZIP 에서 PostgreSQL 파일을 꺼내지 못했습니다(올바른 windows-x64-binaries ZIP 인지 확인).' }
    Move-Item (Join-Path $tmp 'pgsql') (Join-Path $stage 'pg')
    $ver = (& (Join-Path $stage 'pg\bin\postgres.exe') --version)
    Write-Host "  $ver  ($(SizeMB (Join-Path $stage 'pg')) MB)"

    Step '2/5 Node.js 실행 파일'
    New-Item -ItemType Directory -Force -Path (Join-Path $stage 'runtime') | Out-Null
    Copy-Item $env:ProgramFiles\nodejs\node.exe (Join-Path $stage 'runtime\node.exe') -ErrorAction SilentlyContinue
    if (-not (Test-Path (Join-Path $stage 'runtime\node.exe'))) { Copy-Item (Get-Command node).Source (Join-Path $stage 'runtime\node.exe') }
    Write-Host "  node $(& (Join-Path $stage 'runtime\node.exe') -v)"
    # Visual C++ 런타임: 받는 PC 에 없어도 돌도록 같은 폴더에 둔다(앱 로컬 배포)
    foreach ($dll in 'vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll') {
        $src = Join-Path $env:windir "System32\$dll"
        if (Test-Path $src) { foreach ($d in 'runtime', 'pg\bin') { Copy-Item $src (Join-Path $stage "$d\$dll") -Force } }
    }

    Step '3/5 서버·화면 코드'
    $app = Join-Path $stage 'app'
    & robocopy (Join-Path $ProjectDir 'server') (Join-Path $app 'server') /E /NFL /NDL /NJH /NJS /NP /XD node_modules logs uploads backups tile-cache /XF .env .env.production .env.bak env.production *.log ecosystem.config.js | Out-Null
    if ($LASTEXITCODE -ge 8) { Fail "server 복사 오류(robocopy $LASTEXITCODE)" }
    # 화면은 원본(public)이 아니라 난독화본(public-dist)만 담는다 — 지금 public 을 기준으로 새로 만든다(server\build-dist.js)
    Push-Location (Join-Path $ProjectDir 'server')
    try {
        $ErrorActionPreference = 'Continue'
        & node.exe build-dist.js 2>&1 | ForEach-Object { "$_" } | Select-Object -Last 2
        $distCode = $LASTEXITCODE
        $ErrorActionPreference = 'Stop'
        if ($distCode -ne 0) { Fail '난독화 빌드(build-dist.js) 실패' }
    } finally { Pop-Location }
    if (-not (Test-Path (Join-Path $ProjectDir 'public-dist\app.bundle.js'))) { Fail 'public-dist 가 만들어지지 않았습니다.' }
    & robocopy (Join-Path $ProjectDir 'public-dist') (Join-Path $app 'public-dist') /E /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { Fail "public-dist 복사 오류(robocopy $LASTEXITCODE)" }

    Step '4/5 운영용 node_modules (npm ci --omit=dev)'
    Push-Location (Join-Path $app 'server')
    try {
        # npm 은 경고(deprecated 등)를 stderr 로 내는데, Windows PowerShell 5.1 에서는 이것이 오류로 처리되므로 잠시 완화한다
        $ErrorActionPreference = 'Continue'
        & npm.cmd ci --omit=dev --no-audit --no-fund 2>&1 | ForEach-Object { "$_" } | Select-Object -Last 3
        $npmCode = $LASTEXITCODE
        $ErrorActionPreference = 'Stop'
        if ($npmCode -ne 0) { Fail 'npm ci 실패' }
    } finally { Pop-Location }
    Write-Host "  app: $(SizeMB $app) MB"

    Step '5/5 실행 스크립트와 안내문'
    & robocopy (Join-Path $here 'template') $stage /E /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { Fail "template 복사 오류(robocopy $LASTEXITCODE)" }
    Copy-Item (Join-Path $here '포터블_사용법.txt') (Join-Path $stage 'README.txt') -Force
    # 아이콘 파일(실행 관리 창이 머리글·창 아이콘으로 쓴다)
    Copy-Item (Join-Path $here 'assets\app.ico') (Join-Path $stage 'scripts\app.ico') -Force
    Copy-Item (Join-Path $here 'assets\app-256.png') (Join-Path $stage 'scripts\app-256.png') -Force

    # defaults.local.env(이 PC 전용, git에 안 올라감)를 exe 컴파일 전에 먼저 읽는다 — LEGAL_OWNER가
    # 저작권 고지 문구에 필요하기 때문. 나머지 값(VWorld 키 등)은 아래에서 그대로 재사용한다.
    $defLocal = Join-Path $here 'defaults.local.env'
    $dv = @{}
    if (Test-Path $defLocal) {
        foreach ($line in [System.IO.File]::ReadAllLines($defLocal, [System.Text.Encoding]::UTF8)) { if ($line -match '^\s*([A-Z_]+)\s*=\s*(.*)$') { $dv[$Matches[1]] = $Matches[2].Trim() } }
    }
    $legalOwner = $dv['LEGAL_OWNER']
    $copyrightNotice = ''
    if ($legalOwner) { $copyrightNotice = "Copyright (c) $(Get-Date -Format yyyy) $legalOwner. All rights reserved. 사전 동의 없는 복제·배포·수정·역분석을 금지합니다." }
    # 배포본 추적용 숨은 식별자(워터마크) — 패키지마다 자동 생성. exe 어셈블리 메타데이터와
    # app/server/watermark.json(엑셀 조서 문서 속성에 실림 — server/lib/officialLedgerBuild.js 참고)에 심는다.
    $buildId = (Get-Date -Format 'yyyyMMdd') + '-' + ([guid]::NewGuid().ToString('N').Substring(0, 8))
    # PowerShell 5.1의 -Encoding utf8은 BOM을 붙여서, Node의 JSON.parse가 그 BOM 때문에 조용히 실패한다
    # (워터마크가 "빈 값"으로 들어가 버림) — .NET으로 직접 써서 BOM 없는 UTF-8로 만든다.
    $watermarkJson = @{ buildId = $buildId } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText((Join-Path $app 'server\watermark.json'), $watermarkJson, (New-Object System.Text.UTF8Encoding $false))

    # 실행 파일 RoadLedger.exe — 아이콘이 든 작은 시작 프로그램(콘솔 창 없이 실행 관리 창을 띄운다). .NET Framework 의 csc.exe 로 컴파일한다.
    # launcher/Launcher.cs의 자리표시자(__LEGAL_OWNER__ 등)를 실제 값으로 채운 임시 복사본을 컴파일한다
    # (원본 소스에는 빌드마다 바뀌는 값을 남기지 않는다 — delivery-checker/build-portable.js와 같은 방식).
    $csc = Join-Path $env:windir 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    if (-not (Test-Path $csc)) { $csc = Join-Path $env:windir 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
    if (-not (Test-Path $csc)) { Fail 'csc.exe(.NET Framework 4)를 찾을 수 없어 RoadLedger.exe 를 만들 수 없습니다.' }
    $launcherSrc = Get-Content (Join-Path $here 'launcher\Launcher.cs') -Raw -Encoding UTF8
    $launcherSrc = $launcherSrc.Replace('__LEGAL_OWNER__', $legalOwner).Replace('__COPYRIGHT_NOTICE__', $copyrightNotice).Replace('__BUILD_ID__', $buildId)
    $launcherSrcPath = Join-Path $OutDir '_Launcher.generated.cs'
    Set-Content -Path $launcherSrcPath -Value $launcherSrc -Encoding utf8
    $exeOut = Join-Path $stage 'RoadLedger.exe'
    $cscOut = & $csc /nologo /target:winexe "/out:$exeOut" "/win32icon:$(Join-Path $here 'assets\app.ico')" /codepage:65001 /optimize+ /r:System.Windows.Forms.dll /r:System.dll $launcherSrcPath 2>&1
    Remove-Item $launcherSrcPath -Force -ErrorAction SilentlyContinue
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $exeOut)) { Fail "RoadLedger.exe 컴파일 실패:`n$($cscOut -join "`n")" }
    Write-Host "  RoadLedger.exe 생성 ($([math]::Round((Get-Item $exeOut).Length / 1KB)) KB)$(if ($legalOwner) { ' (저작권 고지 포함)' } else { ' (저작권 고지 없음 — defaults.local.env에 LEGAL_OWNER= 추가 시 포함)' })"

    # 배포본 변조 감지 지문(server/lib/integrity.js) — app/server·app/public-dist의 모든 코드 파일을 지문 찍어
    # app/server/integrity.json에 넣는다. 운영 서버(git 배포)에는 이 파일이 없어 검사 자체가 조용히 꺼진다 —
    # 이 포터블 패키지에서만 작동한다. 재패키징할 때마다 "지금 소스" 기준으로 새로 계산된다.
    & node.exe (Join-Path $here 'build-integrity-manifest.js') $app
    if ($LASTEXITCODE -ne 0) { Fail '변조 감지 지문 생성 실패(build-integrity-manifest.js)' }

    # 기본값(VWorld 키, 기본 관리자 계정)을 패키지에 내장한다 — defaults.local.env 는 git 에 올리지 않는 로컬 파일이다.
    # 없으면 처음 실행 때 직접 입력받는 패키지가 된다. 양식: defaults.env.example
    if (Test-Path $defLocal) {
        Copy-Item $defLocal (Join-Path $stage 'scripts\defaults.env') -Force
        $keyShown = if ($dv['VWORLD_API_KEY']) { $dv['VWORLD_API_KEY'].Substring(0, [Math]::Min(8, $dv['VWORLD_API_KEY'].Length)) + '…(내장)' } else { '없음(처음 실행 때 입력)' }
        $adminShown = if ($dv['ADMIN_USER'] -and $dv['ADMIN_PASSWORD']) { "$($dv['ADMIN_USER']) (비밀번호 내장 — 처음 실행 때 묻지 않고 생성)" } else { '없음(처음 실행 때 입력)' }
        $cctvShown = if ($dv['ITS_CCTV_API_KEY']) { '내장' } else { '없음(CCTV 레이어가 비어 있음)' }
        Write-Host "  기본값 내장: VWorld 키 = $keyShown ; CCTV 키 = $cctvShown ; 관리자 계정 = $adminShown"
    } else {
        Write-Host "  기본값 없음(defaults.local.env 가 없음): VWorld 키·관리자 계정은 처음 실행 때 직접 입력받습니다." -ForegroundColor Yellow
    }

    Write-Host ""
    Write-Host "폴더 완성: $stage  (전체 $(SizeMB $stage) MB)" -ForegroundColor Green
    if (-not $NoZip) {
        $zip = Join-Path $OutDir "$Name.zip"
        if (Test-Path $zip) { Remove-Item $zip -Force }
        Push-Location $OutDir
        try { & tar.exe -a -c -f $zip $Name } finally { Pop-Location }
        if ($LASTEXITCODE -ne 0) { Fail 'ZIP 만들기 실패' }
        Write-Host "ZIP 완성: $zip  ($([math]::Round((Get-Item $zip).Length / 1MB, 0)) MB)" -ForegroundColor Green
    }
} finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
