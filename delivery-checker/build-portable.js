// 검수 프로그램을 "설치 없이 폴더째 복사해서 쓰는" 형태로 묶는다.
//   node delivery-checker/build-portable.js            → delivery-checker/dist/검수프로그램/ 폴더
//   node delivery-checker/build-portable.js --zip      → 위 폴더 + delivery-checker/dist/도로대장_납품검수프로그램.zip
// 폴더 구성:  도로대장_납품검수.exe(더블클릭으로 실행 — 제어판 창) · 사용방법.txt · 프로그램 폴더(서버 코드, node, 모듈)
// 이 PC에 설치된 node.exe를 폴더 안(프로그램/runtime)에 같이 넣으므로, 받는 PC에는 Node.js를 설치할 필요가 없다.
// exe 는 .NET Framework 4 의 csc.exe 로 컴파일한다(launcher/Checker.cs).
// DB 스키마(server/db/gov_facility_schema.sql)가 바뀌었으면 먼저 build-schema-snapshot.js를 다시 실행할 것.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const AdmZip = require('../server/node_modules/adm-zip');

const repo = path.join(__dirname, '..');
const outRoot = process.env.CHECKER_DIST ? path.resolve(process.env.CHECKER_DIST) : path.join(__dirname, 'dist');   // 기본 dist. 그 안의 프로그램이 실행 중이면(폴더를 지울 수 없다) CHECKER_DIST 로 다른 곳에 만든다
const outDir = path.join(outRoot, '검수프로그램');
const appDir = path.join(outDir, '프로그램');   // 서버 코드·node·모듈은 이 안에 모아 두어 첫 화면이 단순하게 보이게 한다

// 배포본 추적용 숨은 빌드 식별자(워터마크) — 화면 어디에도 안 보이고, 유출된 사본이 발견됐을 때
// "이 파일이 공식 빌드에서 나온 게 맞는지/언제 만든 건지"를 개발자만 확인할 수 있게 exe·엑셀 조서에 심는다.
const BUILD_ID = new Date().toISOString().slice(0, 10).replace(/-/g, '') + '-' + crypto.randomBytes(4).toString('hex');
// 저작권 고지(법적 대응 조항) — local-portable/defaults.local.env 에 LEGAL_OWNER=이름 을 넣으면 채워진다.
// 안 넣으면(아직 정하지 않았으면) 예전처럼 비워 둔 채로 만든다 — 빌드가 막히지 않는다.
function readLegalOwner() {
    const envFile = path.join(repo, 'local-portable', 'defaults.local.env');
    if (!fs.existsSync(envFile)) return '';
    for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
        const m = line.match(/^\s*LEGAL_OWNER\s*=\s*(.*?)\s*$/);
        if (m) return m[1];
    }
    return '';
}
const LEGAL_OWNER = readLegalOwner();
const COPYRIGHT_NOTICE = LEGAL_OWNER
    ? `Copyright (c) ${new Date().getFullYear()} ${LEGAL_OWNER}. All rights reserved. 사전 동의 없는 복제·배포·수정·역분석을 금지합니다.`
    : '';

// 검수에 실제로 쓰는 서버 코드(server/lib)와 그 DB 파일 — 서버와 같은 코드를 그대로 복사한다.
const LIB_FILES = [
    'bulkImportParse.js', 'routeGeom.js', 'dbfParser.js', 'shpParser.js', 'crsRegistry.js', 'bulkImportSectors.js', 'sigunguExtents.json', // 좌표값 위치 검사에 쓰는 시군구 범위
    'bulkImportAttachments.js', 'bulkImportRank.js', 'routeFileNaming.js', 'looseDrawingPlan.js', 'sheetFit.js', 'looseDrawingGeom.js', 'deliveryGeometryChecks.js', // 구간 도면을 붙일 구간 계산(서버와 같은 코드)
     'zipOpen.js', 'govLayerMap.js', 'schemaLabels.js',
    'govCodebook.js', 'codeAliases.js', // V-1 코드표 대조
    'govLayerGeom.js', // 도형 종류(점/선/면) 점검
    'govColumnCodes.js', // V-1 레이어·칸별 코드 목록
    'codeRevisions.js', // 개정 지침서가 바꾼 코드 보정(govCodebook·govColumnCodes 가 불러온다)
    // 도로대장 조서(검수한 납품 파일로 만드는 국토부 표준서식 엑셀) — 서버 조서와 같은 서식 코드
    'ledgerFromDelivery.js', 'officialLedgerBuild.js', 'officialLedgerForm.js', 'officialLedgerFacilitySheets.js',
    'officialLedgerFacilitySheets2.js', 'officialLedgerBridgeTunnel.js', 'roadRank.js',
];
const MODULES = ['iconv-lite', 'proj4', 'adm-zip', 'exceljs', 'unzipper']; // unzipper: 2GB 넘는 ZIP을 스트리밍으로 풀 때

// 배포본 변조 감지(license/integrity.js) 대상 — "프로그램" 폴더(appDir) 기준 상대경로.
// LIB_FILES가 바뀌면 이 목록도 자동으로 같이 늘어난다.
const UI_FILES = ['activate.html', 'index.html', 'ledger.html', 'map.html'];
const PROTECTED_FILES = [
    'delivery-checker/server.js', 'delivery-checker/checker.js', 'delivery-checker/mapData.js',
    'delivery-checker/license.js', 'delivery-checker/schema-snapshot.json', 'delivery-checker/changelog.json', 'server/watermark.json',
    ...(process.argv.includes('--legacy') ? [] : ['delivery-checker/license/public-key.json', 'delivery-checker/license/machine-id.js']),
    ...UI_FILES.map((f) => 'delivery-checker/public/' + f),
    ...LIB_FILES.map((f) => 'server/lib/' + f),
];

function copy(src, dest) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(src, dest, { recursive: true });
}

// 패키지와 그 의존 패키지를 server/node_modules에서 재귀로 모은다.
// Node 가 모듈을 찾는 순서(자기 node_modules → 위쪽 폴더의 node_modules)를 그대로 따라 의존 관계를 따라간다 —
// 패키지 안에 따로 들어 있는 하위 모듈(예: exceljs/node_modules/archiver)이 필요로 하는 상위 모듈까지 빠짐없이 모으기 위해서다.
// 반환: 복사할 최상위 패키지 이름 집합(하위 모듈은 부모 폴더째 복사된다).
const topModules = path.join(repo, 'server', 'node_modules');
function resolveDep(fromDir, dep) {
    for (let dir = fromDir; ; dir = path.dirname(dir)) {
        const cand = path.join(dir, 'node_modules', dep);
        if (fs.existsSync(path.join(cand, 'package.json'))) return cand;
        if (path.resolve(dir) === path.resolve(repo, 'server') || path.dirname(dir) === dir) return null;
    }
}
function collectModules(names) {
    const seen = new Set();   // 방문한 패키지 폴더
    const top = new Set();
    const visit = (dir) => {
        if (seen.has(dir)) return;
        seen.add(dir);
        const rel = path.relative(topModules, dir);
        if (!rel.startsWith('..')) top.add(rel.split(path.sep)[0].startsWith('@') ? rel.split(path.sep).slice(0, 2).join('/') : rel.split(path.sep)[0]);
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
        for (const dep of Object.keys(pkg.dependencies || {})) {
            const found = resolveDep(dir, dep);
            if (!found) throw new Error('모듈을 찾을 수 없습니다: ' + dep + ' (' + path.basename(dir) + '이(가) 필요로 함 — server에서 npm install 필요)');
            visit(found);
        }
    };
    for (const name of names) {
        const dir = path.join(topModules, name);
        if (!fs.existsSync(dir)) throw new Error('모듈을 찾을 수 없습니다: ' + name + ' (server에서 npm install 필요)');
        visit(dir);
    }
    return top;
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

for (const f of ['server.js', 'checker.js', 'mapData.js', 'license.js', 'schema-snapshot.json', 'changelog.json']) copy(path.join(__dirname, f), path.join(appDir, 'delivery-checker', f));
copy(path.join(__dirname, 'public'), path.join(appDir, 'delivery-checker', 'public'));
copy(path.join(repo, 'public', 'vendor', 'xlsx.full.min.js'), path.join(appDir, 'delivery-checker', 'public', 'vendor', 'xlsx.full.min.js')); // 조서 화면의 엑셀 해석 라이브러리
copy(path.join(repo, 'public', 'data', 'managing_agencies.json'), path.join(appDir, 'delivery-checker', 'data', 'managing_agencies.json')); // 조서의 관리기관 이름
copy(path.join(repo, 'public', 'vendor', 'dxf-parser.js'), path.join(appDir, 'public', 'vendor', 'dxf-parser.js')); // 도면(DXF) 위치 검증 — server/lib/sheetFit.js 가 ../../public/vendor 에서 읽는다
copy(path.join(repo, 'public', 'vendor', 'ol.js'), path.join(appDir, 'delivery-checker', 'public', 'vendor', 'ol.js')); // 지도 화면의 지도 라이브러리(OpenLayers)
// 브이월드 배경지도 키 — 시스템의 로컬 설정(local-portable/defaults.local.env, git 에 올라가지 않음)에서 읽어 패키지에 넣는다(내부 직원용).
// 키가 없으면 vworld.json 을 만들지 않고, 지도 화면은 배경지도 버튼을 끈 채(도형만)로 열린다.
{
    const envFile = path.join(repo, 'local-portable', 'defaults.local.env');
    const env = {};
    if (fs.existsSync(envFile)) for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) { const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/); if (m) env[m[1]] = m[2]; }
    if (env.VWORLD_API_KEY) {
        fs.writeFileSync(path.join(appDir, 'delivery-checker', 'vworld.json'), JSON.stringify({ apiKey: env.VWORLD_API_KEY, referer: env.VWORLD_REFERER || 'http://localhost/' }));
        console.log('브이월드 배경지도 키 포함(local-portable/defaults.local.env)');
    } else console.log('브이월드 키가 없어 배경지도 없이 만듭니다(local-portable/defaults.local.env 의 VWORLD_API_KEY).');
}
// 접근 제한 방식 — 기본은 PC별 활성화(기기 잠금): 관리자 공개키(license/public-key.json)를 넣으면 license.js 가 그 방식으로 동작한다.
// `--legacy` 로 빌드하면 공개키 없이 옛 방식(받는 쪽 전체가 같은 활성화 코드 하나를 공유, license/code-hash.json)으로 만든다 — 되돌리는 방법.
const LEGACY = process.argv.includes('--legacy');
if (LEGACY) {
    // 평문 활성화 코드는 어디에도 없다(license/set-code.js 주석 참고).
    const hashFile = path.join(__dirname, 'license', 'code-hash.json');
    if (!fs.existsSync(hashFile)) throw new Error('license/code-hash.json 이 없습니다 — delivery-checker/license 폴더에서 node set-code.js <활성화 코드> 를 먼저 실행하세요.');
    copy(hashFile, path.join(appDir, 'delivery-checker', 'license', 'code-hash.json'));
    console.log('접근 제한: 공유 활성화 코드 방식(--legacy)');
} else {
    const pubFile = path.join(__dirname, 'license', 'public-key.json');
    if (!fs.existsSync(pubFile)) throw new Error('license/public-key.json 이 없습니다 — delivery-checker/license 폴더에서 node issue-license.js --init 을 먼저 실행하세요(PC별 활성화용 키 만들기). 옛 방식으로 만들려면 --legacy 를 붙이세요.');
    copy(pubFile, path.join(appDir, 'delivery-checker', 'license', 'public-key.json'));
    copy(path.join(__dirname, 'license', 'machine-id.js'), path.join(appDir, 'delivery-checker', 'license', 'machine-id.js'));
    console.log('접근 제한: PC별 활성화(기기 잠금)');
}
copy(path.join(__dirname, 'license', 'integrity.js'), path.join(appDir, 'delivery-checker', 'license', 'integrity.js'));
for (const f of LIB_FILES) copy(path.join(repo, 'server', 'lib', f), path.join(appDir, 'server', 'lib', f));
copy(path.join(repo, 'server', 'db', 'gov_facility_schema.sql'), path.join(appDir, 'server', 'db', 'gov_facility_schema.sql'));
// 배포본 추적용 숨은 식별자 — 화면에 안 보이고, 엑셀 조서 문서 속성(관리자)에 조용히 실린다(officialLedgerBuild.js 참고).
// server/watermark.json에 두는 이유: officialLedgerBuild.js가 "server/" 기준 고정 경로 하나로 찾기 때문
// (local-portable도 같은 규칙을 쓴다 — server/lib/officialLedgerBuild.js 주석 참고).
fs.writeFileSync(path.join(appDir, 'server', 'watermark.json'), JSON.stringify({ buildId: BUILD_ID }));
// 배포본 변조 감지용 지문 — 핵심 파일이 전부 복사된 지금 상태를 기준으로 계산해서 넣는다(license/integrity.js 참고).
// 재빌드할 때마다 "지금 소스" 기준으로 새로 계산되므로, 정상적인 소스 수정 → 재빌드 작업은 영향받지 않는다.
{
    const integrity = require('./license/integrity');
    const manifest = integrity.buildManifest(appDir, PROTECTED_FILES);
    fs.writeFileSync(path.join(appDir, 'delivery-checker', 'license', 'integrity.json'), JSON.stringify(manifest, null, 2));
    console.log('변조 감지 지문 생성:', PROTECTED_FILES.length, '개 파일');
}
for (const m of collectModules(MODULES)) copy(path.join(repo, 'server', 'node_modules', m), path.join(appDir, 'node_modules', m));
copy(process.execPath, path.join(appDir, 'runtime', 'node.exe'));
// 문제가 생겼을 때만 쓰는 콘솔 실행(오류 메시지를 직접 볼 수 있다) — 평소에는 exe 를 쓴다
copy(path.join(__dirname, '검수프로그램.bat'), path.join(appDir, '콘솔로_실행(문제해결용).bat'));
copy(path.join(__dirname, '사용방법.txt'), path.join(outDir, '사용방법.txt'));

// 실행 파일(제어판 창) — csc.exe(.NET Framework 4)로 컴파일한다. 아이콘과 머리글 로고를 담는다.
// launcher/Checker.cs의 저작권 고지·숨은 빌드 식별자 자리표시자(__LEGAL_OWNER__ 등)를 실제 값으로
// 채운 임시 복사본을 만들어 그걸 컴파일한다 — 원본 소스에는 빌드마다 바뀌는 값을 남기지 않는다.
const escCs = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
let checkerSrc = fs.readFileSync(path.join(__dirname, 'launcher', 'Checker.cs'), 'utf8');
checkerSrc = checkerSrc.replace('__LEGAL_OWNER__', escCs(LEGAL_OWNER)).replace('__COPYRIGHT_NOTICE__', escCs(COPYRIGHT_NOTICE)).replace('__BUILD_ID__', escCs(BUILD_ID));
const checkerSrcPath = path.join(outRoot, '_Checker.generated.cs');
fs.writeFileSync(checkerSrcPath, checkerSrc);

const exeName = '도로대장_납품검수.exe';
const winDir = process.env.windir || 'C:/Windows';
const csc = [path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')].find((f) => fs.existsSync(f));
if (!csc) throw new Error('csc.exe(.NET Framework 4)를 찾을 수 없어 실행 파일을 만들 수 없습니다.');
const exeOut = path.join(outDir, exeName);
const cscArgs = ['/nologo', '/target:winexe', '/out:' + exeOut, '/win32icon:' + path.join(__dirname, 'assets', 'checker.ico'),
    '/codepage:65001', '/optimize+', '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/r:System.dll',
    '/resource:' + path.join(__dirname, 'assets', 'checker-256.png') + ',logo.png', checkerSrcPath];
const r = require('child_process').spawnSync(csc, cscArgs, { encoding: 'utf8' });
fs.rmSync(checkerSrcPath, { force: true });
if (r.status !== 0 || !fs.existsSync(exeOut)) throw new Error('실행 파일 컴파일 실패: ' + (r.stdout || '') + (r.stderr || ''));
console.log('실행 파일 생성:', exeName, `(${Math.round(fs.statSync(exeOut).size / 1024)} KB)`, LEGAL_OWNER ? '(저작권 고지 포함)' : '(저작권 고지 없음 — local-portable/defaults.local.env 에 LEGAL_OWNER= 추가 시 포함)');
console.log('폴더 생성:', outDir);

if (process.argv.includes('--zip')) {
    const zip = new AdmZip();
    zip.addLocalFolder(outDir, '검수프로그램');
    const zipPath = path.join(outRoot, '도로대장_납품검수프로그램.zip');
    zip.writeZip(zipPath);
    console.log('ZIP 생성:', zipPath, `(${(fs.statSync(zipPath).size / 1048576).toFixed(1)} MB)`);
}
