// 본 프로그램(도로대장 납품 검수)은 저작권법의 보호를 받습니다. 소유권자의 사전 동의 없는 복제·배포·수정·역분석을 금지합니다.
//
// 검수 프로그램 접근 제한 — road-ledger-app 서버·DB와 완전히 분리된 독립 기능이다(서버도 인터넷도
// 필요 없다). 받는 쪽 전체가 공유하는 활성화 코드 하나(license/set-code.js로 관리자가 정함)로 잠그고,
// 한 번 맞히면 이 PC에서는 UNLOCK_DAYS일 동안 다시 묻지 않는다. 지나면 같은 활성화 코드로 다시 풀면 된다
// (기기별로 다른 코드를 발급하거나 원격으로 해지하는 기능은 없다 — 복잡한 요구가 아니라서 일부러 뺐다).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const integrity = require('./license/integrity');   // 배포본 파일 변조 감지(활성화 코드와는 별개) — license/integrity.js 주석 참고

const STATE_PATH = path.join(__dirname, 'license-state.json');
const HASH_PATH = path.join(__dirname, 'license', 'code-hash.json');
const UNLOCK_DAYS = 180;

function loadState() { try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch (e) { return null; } }
function saveState(state) { fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2)); }

function status() {
    if (!integrity.verify().ok) return { status: 'locked', reason: 'tampered' };
    const state = loadState();
    if (!state || !state.unlockedAt) return { status: 'locked' };
    const ageMs = Date.now() - new Date(state.unlockedAt).getTime();
    const daysLeft = UNLOCK_DAYS - ageMs / (24 * 3600 * 1000);
    if (daysLeft <= 0) return { status: 'locked', reason: 'expired' };
    return { status: 'ok', daysLeft: Math.ceil(daysLeft) };
}

function unlock(passwordInput) {
    if (!integrity.verify().ok) return { ok: false, error: '프로그램 파일이 원본과 달라 활성화할 수 없습니다. 내려받은 그대로(수정 없이) 다시 설치하세요.' };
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

module.exports = { status, unlock, UNLOCK_DAYS };
