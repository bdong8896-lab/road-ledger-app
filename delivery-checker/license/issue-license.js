// 검수 프로그램 PC별 활성화 코드 발급 도구 — 관리자 PC에서만 실행한다(받는 쪽 패키지에는 들어가지 않는다).
//
//   처음 한 번(키 만들기):   node issue-license.js --init
//   PC별 활성화 코드 발급:   node issue-license.js <신청코드> [--days N] [--name 메모]
//
// 신청 코드는 받는 쪽이 처음 실행했을 때 화면에 뜨는 XXXXX-XXXXX-XXXXX-XXXXX 입니다.
// 기본은 기한 없음(그 PC에서 계속 사용). 기간을 두려면 --days 180 처럼 일 수를 준다. --name 은 누구에게 줬는지 적어 두는 메모(발급 기록에만 남는다).
//
// 비밀키(private.pem)는 저장소 밖 — 기본 %USERPROFILE%\.road-ledger-license\ (환경변수 LICENSE_KEY_DIR 로 바꿀 수 있음)에
// 만든다. 절대 git 에 올리거나 남에게 주지 마세요. 잃어버리면 새 활성화 코드를 만들 수 없고(키를 새로 만들어 프로그램을 다시
// 빌드·배포해야 함), 남이 갖게 되면 누구나 활성화 코드를 만들 수 있습니다. 백업은 안전한 곳에 따로 두세요.
// 공개키(public-key.json)는 비밀이 아니며, 빌드할 때 패키지에 들어가 활성화 코드의 서명을 확인하는 데 쓰입니다.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { normalizeRequestCode, formatRequestCode } = require('./machine-id');

const KEY_DIR = process.env.LICENSE_KEY_DIR ? path.resolve(process.env.LICENSE_KEY_DIR) : path.join(os.homedir(), '.road-ledger-license');
const PRIVATE_PATH = path.join(KEY_DIR, 'private.pem');
const LOG_PATH = path.join(KEY_DIR, 'issued.csv');
const PUBLIC_PATH = path.join(__dirname, 'public-key.json');

const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const pad2 = (n) => String(n).padStart(2, '0');

// 예전에 BOM 없이 만든 발급 기록도 한 번 고쳐 둔다 — 내용은 그대로 두고 맨 앞에 BOM만 붙인다.
function ensureBom(file) {
    const buf = fs.readFileSync(file);
    if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return;
    fs.writeFileSync(file, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), buf]));
}

function die(msg) { console.error(msg); process.exit(1); }

function init() {
    if (fs.existsSync(PRIVATE_PATH)) die(`이미 비밀키가 있습니다: ${PRIVATE_PATH}\n(덮어쓰면 지금까지 발급한 활성화 코드가 모두 무효가 되고 프로그램을 다시 빌드·배포해야 해서 막아 두었습니다. 정말 새로 만들려면 그 파일을 직접 옮겨 두고 다시 실행하세요.)`);
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    fs.mkdirSync(KEY_DIR, { recursive: true });
    fs.writeFileSync(PRIVATE_PATH, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    fs.writeFileSync(PUBLIC_PATH, JSON.stringify({ publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) }, null, 2));
    console.log('키를 만들었습니다.');
    console.log('  비밀키(절대 공유·커밋 금지, 백업 필수):', PRIVATE_PATH);
    console.log('  공개키(빌드 때 패키지에 들어감):        ', PUBLIC_PATH);
    console.log('이제 검수 프로그램을 다시 빌드하세요:  node delivery-checker/build-portable.js --zip');
}

function issue(codeArg, days, name) {
    const req = normalizeRequestCode(codeArg);
    if (!req) die('신청 코드 형식이 올바르지 않습니다. 화면에 뜬 XXXXX-XXXXX-XXXXX-XXXXX 20자리를 그대로 입력하세요.');
    if (!fs.existsSync(PRIVATE_PATH)) die(`비밀키가 없습니다. 먼저 키를 만드세요:  node issue-license.js --init\n(찾은 위치: ${PRIVATE_PATH})`);
    const privateKey = crypto.createPrivateKey(fs.readFileSync(PRIVATE_PATH, 'utf8'));
    const now = new Date();
    let exp = '0';
    let expLabel = '기한 없음';
    if (days > 0) {
        const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
        exp = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
        expLabel = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}까지`;
    }
    const issued = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}`;
    const memo = String(name || '').replace(/[|\r\n]/g, ' ').slice(0, 60);
    const payload = Buffer.from(['v1', req, exp, issued, memo].join('|'), 'utf8');
    const token = b64u(payload) + '.' + b64u(crypto.sign(null, payload, privateKey));
    // 엑셀은 BOM 없는 UTF-8 CSV를 ANSI로 읽어 한글이 깨진다 — 새 파일이면 맨 앞에 BOM을 붙인다(이어 쓰는 파일은 이미 붙어 있다).
    if (!fs.existsSync(LOG_PATH) || fs.statSync(LOG_PATH).size === 0) fs.writeFileSync(LOG_PATH, '\uFEFF');
    else ensureBom(LOG_PATH);
    fs.appendFileSync(LOG_PATH, `${now.toISOString()},${formatRequestCode(req)},${exp},"${memo.replace(/"/g, '""')}"\n`);
    console.log(`신청 코드: ${formatRequestCode(req)}   사용 기간: ${expLabel}${memo ? `   메모: ${memo}` : ''}`);
    console.log('\n아래 활성화 코드를 한 줄 그대로 받는 사람에게 전달하세요(이 PC 전용):\n');
    console.log(token);
    console.log(`\n(발급 기록: ${LOG_PATH})`);
}

const args = process.argv.slice(2);
if (args.includes('--init')) init();
else {
    const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
    const days = flag('--days') !== undefined ? Number(flag('--days')) : 0; // 기본: 기한 없음
    if (!Number.isInteger(days) || days < 0) die('--days 는 0 이상의 정수여야 합니다(0 = 기한 없음).');
    const code = args.find((a, i) => !a.startsWith('--') && !['--days', '--name'].includes(args[i - 1]));
    if (!code) die('사용법:\n  node issue-license.js --init\n  node issue-license.js <신청코드> [--days N] [--name 메모]');
    issue(code, days, flag('--name'));
}
