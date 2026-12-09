// 배포본 변조(파일 직접 수정) 감지 — delivery-checker/license/integrity.js와 같은 방식이다.
// 핵심 차이: 이 모듈은 "항상 git으로 배포되는 운영 서버"와 "local-portable로 통째로 복사되는
// 포터블 패키지"에서 똑같이 쓰인다. 운영 서버에는 애초에 integrity.json을 만들어 주는 과정이 없으므로
// (git pull로만 배포됨), 매니페스트가 없으면 "통과(ok:true)"로 처리한다 — 그래야 운영 서버 동작에
// 영향이 없다. local-portable/build-package.ps1이 패키지를 만들 때만 server/integrity.json을
// 생성하므로, 변조 감지는 그 포터블 패키지에서만 실제로 작동한다.
//
// 단순 SHA-256 대신 비밀키를 섞은 HMAC을 쓰는 이유: 파일을 고친 뒤 "파일 내용의 해시값을 다시 계산해서
// integrity.json에 끼워 넣는" 식으로 간단히 우회되는 걸 막기 위해서다 — 다만 이 파일을 그대로 열어보면
// KEY가 보이므로 완벽한 차단은 아니다(delivery-checker/license/integrity.js 주석 참고).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KEY = 'b3a7f05e9c1d48e6a2f0937bc5e81d4a6f29c0d83e715ab49f6c2d0a8e37b519';

function fingerprint(buf) {
    return crypto.createHmac('sha256', KEY).update(buf).digest('hex');
}

// 빌드/패키징 시 호출 — root(= server 폴더의 부모, 즉 "app" 폴더) 기준 상대경로 목록을 지문으로 만든다.
function buildManifest(root, relFiles) {
    const hashes = {};
    for (const f of relFiles) hashes[f] = fingerprint(fs.readFileSync(path.join(root, f)));
    return { files: relFiles, hashes };
}

// 실행 시 호출 — server/integrity.json이 없으면(=운영 서버의 평소 배포 방식) 검사를 건너뛴다.
function verify(root) {
    const manifestPath = path.join(__dirname, '..', 'integrity.json');
    if (!fs.existsSync(manifestPath)) return { ok: true, skipped: true };
    root = root || path.join(__dirname, '..', '..');
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
    catch (e) { return { ok: false, reason: 'invalid-manifest' }; }
    for (const f of manifest.files) {
        let actual;
        try { actual = fingerprint(fs.readFileSync(path.join(root, f))); }
        catch (e) { return { ok: false, reason: 'missing-file', file: f }; }
        if (actual !== manifest.hashes[f]) return { ok: false, reason: 'modified', file: f };
    }
    return { ok: true };
}

module.exports = { buildManifest, verify };
