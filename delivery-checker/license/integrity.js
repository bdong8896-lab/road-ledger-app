// 배포본 변조(파일 직접 수정) 감지 — 활성화 코드(code-hash.json)와는 별개의 체크다.
// 핵심 로직 파일들(server.js·checker.js·mapData.js·license.js·schema-snapshot.json·server/lib의 검사 로직)이
// build-portable.js 로 패키지를 만든 뒤 바뀌었는지 확인한다.
//
// 정상적인 개발 흐름(소스 수정 → build-portable.js 재실행)에는 전혀 영향 없다 — 재빌드할 때마다
// license/integrity.json 이 "지금 복사된 파일" 기준으로 새로 계산되어 자동으로 반영되기 때문이다.
// 걸리는 경우는 딱 하나, 이미 만들어진 배포본(ZIP을 풀거나 exe와 같은 폴더)의 파일을 빌드 과정 없이
// 직접 열어서 고친 경우뿐이다.
//
// 단순 SHA-256 대신 비밀키를 섞은 HMAC을 쓰는 이유: 파일을 고친 뒤 "파일 내용의 해시값을 다시 계산해서
// integrity.json에 끼워 넣는" 식으로 간단히 우회되는 걸 막기 위해서다 — 아래 KEY를 알아야 매니페스트를
// 다시 만들 수 있다. 다만 이 파일을 열어보면 KEY 자체가 그대로 보이므로 "분석"까지 막는 장치는 아니고,
// "파일 몇 개 고치고 그대로 재배포"를 간단히 못 하게 만드는 정도의 장벽이다(난독화를 함께 적용하면 KEY를
// 찾기 더 어려워진다 — server/build-dist.js가 쓰는 javascript-obfuscator를 이 파일에도 적용할 수 있다).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KEY = 'c8f1b7e2a0d94c6fa3e8b215d7904e1f8b6a2c0e4d7591fa0c3e86b2d4f17a95';

function fingerprint(buf) {
    return crypto.createHmac('sha256', KEY).update(buf).digest('hex');
}

// 빌드 시(build-portable.js) 호출 — appRoot(= 배포 패키지의 "프로그램" 폴더) 기준 상대경로 목록을 지문으로 만든다.
function buildManifest(appRoot, relFiles) {
    const hashes = {};
    for (const f of relFiles) hashes[f] = fingerprint(fs.readFileSync(path.join(appRoot, f)));
    return { files: relFiles, hashes };
}

// 실행 시(license.js·server.js) 호출 — 지금 디스크에 있는 파일들을 다시 지문 찍어 매니페스트와 대조한다.
// appRoot을 안 주면 이 파일(license/integrity.js)이 실제로 놓인 위치에서 "프로그램" 폴더를 역산한다.
function verify(appRoot) {
    appRoot = appRoot || path.join(__dirname, '..', '..');
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'integrity.json'), 'utf8')); }
    catch (e) { return { ok: false, reason: 'missing-manifest' }; }
    for (const f of manifest.files) {
        let actual;
        try { actual = fingerprint(fs.readFileSync(path.join(appRoot, f))); }
        catch (e) { return { ok: false, reason: 'missing-file', file: f }; }
        if (actual !== manifest.hashes[f]) return { ok: false, reason: 'modified', file: f };
    }
    return { ok: true };
}

module.exports = { buildManifest, verify };
