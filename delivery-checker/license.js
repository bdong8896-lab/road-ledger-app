// 본 프로그램(도로대장 납품 검수)은 저작권법의 보호를 받습니다. 소유권자의 사전 동의 없는 복제·배포·수정·역분석을 금지합니다.
//
// 검수 프로그램 접근 제한 — road-ledger-app 서버·DB와 완전히 분리된 독립 기능이다(서버도 인터넷도 필요 없다).
// 두 가지 방식이 있고, 어느 쪽인지는 "패키지에 license/public-key.json 이 들어 있는가"로 정한다(빌드가 정한다).
//
//  ● PC별 활성화(기본, 기기 잠금) — public-key.json 이 있을 때
//    처음 실행하면 이 PC의 "신청 코드"가 화면에 뜬다. 관리자가 그 신청 코드로 license/issue-license.js 를 돌려
//    "이 PC 전용 활성화 코드"를 만들어 주고, 받는 쪽이 입력하면 열린다. 활성화 코드는 관리자의 비밀키로 전자서명한
//    값(신청 코드·만료일 포함)이고 프로그램에는 검증용 공개키만 있다. 폴더를 다른 PC로 복사하면 신청 코드가 달라져
//    그 활성화 코드로는 열리지 않는다(새로 발급받아야 한다). 코드가 유출돼도 그 PC 밖에서는 쓸 수 없다.
//  ● 공유 활성화 코드(옛 방식, 빌드에 --legacy) — public-key.json 이 없을 때
//    받는 쪽 전체가 같은 활성화 코드 하나(license/set-code.js)를 쓰고, 한 번 맞히면 UNLOCK_DAYS일 동안 안 묻는다.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const integrity = require('./license/integrity');   // 배포본 파일 변조 감지(활성화 코드와는 별개) — license/integrity.js 주석 참고

const STATE_PATH = path.join(__dirname, 'license-state.json');
const HASH_PATH = path.join(__dirname, 'license', 'code-hash.json');
const PUBKEY_PATH = path.join(__dirname, 'license', 'public-key.json');
const UNLOCK_DAYS = 180; // 옛(공유 코드) 방식에서만 쓴다. PC별 방식은 활성화 코드 안의 만료일을 따른다.
const DAY_MS = 24 * 3600 * 1000;

function loadState() { try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch (e) { return null; } }
function saveState(state) { fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2)); }

// ---- PC별 활성화 ----------------------------------------------------------------------------------------
let pubKeyCache;
function publicKey() {
    if (pubKeyCache !== undefined) return pubKeyCache;
    try {
        const j = JSON.parse(fs.readFileSync(PUBKEY_PATH, 'utf8'));
        pubKeyCache = crypto.createPublicKey(j.publicKeyPem);
    } catch (e) { pubKeyCache = null; }
    return pubKeyCache;
}
const isPcMode = () => fs.existsSync(PUBKEY_PATH);
const machine = () => require('./license/machine-id');

const b64uDecode = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

// 활성화 코드 = base64url(payload) + '.' + base64url(서명). payload = "v1|신청코드|만료일(YYYYMMDD, 0=기한 없음)|발급일|메모"
// 반환: { ok:true, expiresAt(Date|null), name, issued } 또는 { ok:false, reason, error }
function verifyLicense(token) {
    const key = publicKey();
    if (!key) return { ok: false, reason: 'no-key', error: '활성화 설정 파일(공개키)이 없습니다. 프로그램을 다시 받아 설치하세요.' };
    const parts = String(token || '').replace(/\s+/g, '').split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: 'format', error: '활성화 코드 형식이 올바르지 않습니다. 받은 코드를 처음부터 끝까지 그대로 붙여 넣으세요.' };
    let payload, sig;
    try { payload = b64uDecode(parts[0]); sig = b64uDecode(parts[1]); } catch (e) { return { ok: false, reason: 'format', error: '활성화 코드 형식이 올바르지 않습니다.' }; }
    let valid = false;
    try { valid = crypto.verify(null, payload, key, sig); } catch (e) { valid = false; }
    if (!valid) return { ok: false, reason: 'signature', error: '활성화 코드가 올바르지 않습니다.' };
    const [ver, req, exp, issued, ...rest] = payload.toString('utf8').split('|');
    if (ver !== 'v1') return { ok: false, reason: 'version', error: '이 프로그램에서 쓸 수 없는 활성화 코드입니다.' };
    const mine = machine().requestCode();
    if (!mine) return { ok: false, reason: 'no-machine-id', error: '이 PC의 고유값을 읽을 수 없어 활성화할 수 없습니다. 담당자에게 문의하세요.' };
    if (req !== mine) return { ok: false, reason: 'other-pc', error: '이 활성화 코드는 다른 PC용입니다. 화면의 신청 코드를 담당자에게 보내 이 PC 전용 활성화 코드를 새로 받으세요.' };
    let expiresAt = null;
    if (exp && exp !== '0') {
        const m = /^(\d{4})(\d{2})(\d{2})$/.exec(exp);
        if (!m) return { ok: false, reason: 'format', error: '활성화 코드 형식이 올바르지 않습니다.' };
        expiresAt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59); // 만료일 당일 끝까지 사용 가능
    }
    if (expiresAt && expiresAt.getTime() < Date.now()) return { ok: false, reason: 'expired', error: '활성화 코드의 사용 기간이 지났습니다. 신청 코드를 담당자에게 보내 새 코드를 받으세요.' };
    return { ok: true, expiresAt, issued, name: rest.join('|') };
}

function pcStatus() {
    const requestCode = machine().formatRequestCode(machine().requestCode());
    const base = { mode: 'pc', requestCode };
    const state = loadState();
    if (!state || !state.license) return { ...base, status: 'locked' };
    const v = verifyLicense(state.license);
    if (!v.ok) return { ...base, status: 'locked', reason: v.reason, error: v.error };
    return { ...base, status: 'ok', daysLeft: v.expiresAt ? Math.max(1, Math.ceil((v.expiresAt.getTime() - Date.now()) / DAY_MS)) : null };
}

function pcUnlock(input) {
    const token = String(input || '').trim();
    if (!token) return { ok: false, error: '활성화 코드를 입력하세요.' };
    const v = verifyLicense(token);
    if (!v.ok) return { ok: false, error: v.error };
    saveState({ license: token.replace(/\s+/g, ''), activatedAt: new Date().toISOString() });
    return { ok: true };
}

// ---- 공유 활성화 코드(옛 방식) --------------------------------------------------------------------------
function legacyStatus() {
    const state = loadState();
    if (!state || !state.unlockedAt) return { mode: 'legacy', status: 'locked' };
    const ageMs = Date.now() - new Date(state.unlockedAt).getTime();
    const daysLeft = UNLOCK_DAYS - ageMs / DAY_MS;
    if (daysLeft <= 0) return { mode: 'legacy', status: 'locked', reason: 'expired' };
    return { mode: 'legacy', status: 'ok', daysLeft: Math.ceil(daysLeft) };
}

function legacyUnlock(passwordInput) {
    let hashInfo;
    try { hashInfo = JSON.parse(fs.readFileSync(HASH_PATH, 'utf8')); }
    catch (e) { return { ok: false, error: '활성화 코드 설정 파일이 없습니다. 프로그램을 다시 받아 설치하세요.' }; }
    const input = String(passwordInput || '');
    if (!input) return { ok: false, error: '활성화 코드를 입력하세요.' };
    const hash = crypto.scryptSync(input, hashInfo.salt, 32);
    const stored = Buffer.from(hashInfo.hash, 'hex');
    const match = hash.length === stored.length && crypto.timingSafeEqual(hash, stored);
    if (!match) return { ok: false, error: '활성화 코드가 올바르지 않습니다.' };
    saveState({ unlockedAt: new Date().toISOString() });
    return { ok: true };
}

// ---- 공통 입구 ----------------------------------------------------------------------------------------
function status() {
    if (!integrity.verify().ok) return { status: 'locked', reason: 'tampered', mode: isPcMode() ? 'pc' : 'legacy' };
    return isPcMode() ? pcStatus() : legacyStatus();
}

function unlock(input) {
    if (!integrity.verify().ok) return { ok: false, error: '프로그램 파일이 원본과 달라 활성화할 수 없습니다. 내려받은 그대로(수정 없이) 다시 설치하세요.' };
    return isPcMode() ? pcUnlock(input) : legacyUnlock(input);
}

module.exports = { status, unlock, UNLOCK_DAYS, verifyLicense };
