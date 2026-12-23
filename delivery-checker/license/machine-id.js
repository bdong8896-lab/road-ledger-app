// 이 PC의 "신청 코드" — PC별 활성화(기기 잠금)에서 활성화 코드를 이 PC에만 묶는 데 쓴다.
// Windows의 MachineGuid(OS를 설치할 때 만들어지는 PC 고유값)를 그대로 보여 주지 않고, 이 프로그램 전용 값을
// 섞어 해시한 20자리로 바꾼다(다른 프로그램의 신청 코드와 겹치지 않고, 원래 값을 알아낼 수도 없다).
// 폴더를 다른 PC로 복사하면 그 PC의 MachineGuid가 달라서 신청 코드도 달라진다 → 기존 활성화 코드가 통하지 않는다.
// 한계: 디스크 통째 복제·가상머신 복제본은 같은 값을 갖고, Windows를 다시 설치하면 값이 바뀐다.
const fs = require('fs');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // 헷갈리는 글자(I, L, O, U)를 뺀 32글자
const APP_SALT = 'road-ledger-delivery-checker/pc-lock/v1';

function rawMachineId() {
    if (process.platform === 'win32') {
        try {
            const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64'],
                { encoding: 'utf8', windowsHide: true, timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] });
            const m = out.match(/MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]{16,})/);
            if (m) return m[1].toLowerCase();
        } catch (e) { /* 아래에서 null */ }
        return null;
    }
    for (const f of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        try { const v = fs.readFileSync(f, 'utf8').trim(); if (v) return v.toLowerCase(); } catch (e) { /* 다음 후보 */ }
    }
    return null;
}

let cached; // 한 번 읽으면 프로그램이 켜져 있는 동안 그대로 쓴다
// 20자리 신청 코드(하이픈 없는 형태). 이 PC의 고유값을 못 읽으면 null.
function requestCode() {
    if (cached !== undefined) return cached;
    const raw = rawMachineId();
    if (!raw) { cached = null; return cached; }
    const digest = crypto.createHash('sha256').update(APP_SALT + '|' + raw).digest();
    let code = '';
    for (let i = 0; i < 20; i++) code += ALPHABET[digest[i] & 31];
    cached = code;
    return cached;
}

// 사람이 읽고 옮겨 적기 좋은 모양: XXXXX-XXXXX-XXXXX-XXXXX
function formatRequestCode(code) {
    return code ? code.match(/.{1,5}/g).join('-') : '';
}

// 사용자가 입력/붙여넣은 신청 코드 정리(하이픈·공백 제거, 대문자). 형식이 틀리면 null.
function normalizeRequestCode(input) {
    const s = String(input || '').replace(/[\s-]/g, '').toUpperCase();
    return /^[0-9A-HJKMNP-TV-Z]{20}$/.test(s) ? s : null;
}

module.exports = { requestCode, formatRequestCode, normalizeRequestCode };
