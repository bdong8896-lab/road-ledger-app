// 납품 원본 SHP/DBF 보관 — 일괄등록(확정)할 때 받은 그대로의 레이어 파일을 서버에 남긴다.
//
// 시스템은 SHP/DBF를 읽어 DB(gov_* 테이블)에 넣어 쓰고, 내보내기는 DB에서 새로 만든다(lib/sectionExport.js). 그러면
//   - 업체가 실제로 낸 파일(필드 폭·행 순서·바이트가 내보낸 파일과 다르다)을 증빙으로 보여 줄 수 없고,
//   - 등록 코드의 오류를 고친 뒤 다시 반영하려면 원본 ZIP을 어딘가에서 다시 구해야 했다
//     (등록이 끝나면 bulk-import-incoming 의 원본 폴더는 지워진다).
// 그래서 등록할 때 레이어 파일만(사진·보고서·도면은 이미 서버에 저장되므로 제외) 배치별로 보관한다. 용량은 작다(2차분 약 20MB).
//
// 위치: uploads/delivery-originals/<시군구>/batch-<번호>/  — 납품 폴더의 상대 경로를 그대로 유지하고 manifest.json 을 둔다.
// 이 폴더는 자동으로 지우지 않는다(일괄등록 이력의 30일·10건 보관 규칙과 무관). "이 등록 취소(되돌리기)"를 해도 남는다 —
// 업체가 낸 파일이라는 기록이기 때문이다.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const { sigunguFolder } = require('./uploadPaths');

const ORIGINALS_ROOT = path.join(config.uploadDir, 'delivery-originals');
// 레이어 파일 확장자(SHP 묶음 + DBF + 인코딩 표시). 대소문자 무시.
const KEEP_EXT = new Set(['.shp', '.shx', '.dbf', '.prj', '.cpg', '.sbn', '.sbx', '.qix']);
// 사진·보고서 폴더는 서버에 따로 저장되므로 제외한다.
const SKIP_DIR = new Set(['photo', 'str']);

function batchDir(sigunguCode, batchId) {
    return path.join(ORIGINALS_ROOT, sigunguFolder(sigunguCode), `batch-${batchId}`);
}

function* walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
            if (SKIP_DIR.has(e.name.toLowerCase())) continue;
            yield* walk(p);
        } else if (e.isFile() && KEEP_EXT.has(path.extname(e.name).toLowerCase())) yield p;
    }
}

function sha256File(file) {
    return new Promise((resolve, reject) => {
        const h = crypto.createHash('sha256');
        fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
    });
}

// extractDir 아래의 레이어 파일을 모두 보관한다. 반환: { dir, files, bytes } — 보관할 파일이 없으면 null.
// 실패해도 등록 자체는 계속되도록 호출하는 쪽에서 try/catch 한다.
async function archiveOriginals({ extractDir, sigunguCode, batchId, sourceLabel, user }) {
    if (!batchId) return null; // 이력 없이 진행하는 등록은 보관할 단위가 없다
    const dest = batchDir(sigunguCode, batchId);
    const files = [];
    let bytes = 0;
    for (const src of walk(extractDir)) {
        const rel = path.relative(extractDir, src);
        const out = path.join(dest, rel);
        await fs.promises.mkdir(path.dirname(out), { recursive: true });
        await fs.promises.copyFile(src, out);
        const size = fs.statSync(out).size;
        bytes += size;
        files.push({ path: rel.split(path.sep).join('/'), size, sha256: await sha256File(out) });
    }
    if (!files.length) return null;
    const manifest = {
        batchId, sigunguCode: sigunguCode || null, sourceLabel: sourceLabel || null,
        archivedAt: new Date().toISOString(), archivedBy: user && user.username ? String(user.username) : null,
        fileCount: files.length, bytes, files,
    };
    await fs.promises.writeFile(path.join(dest, 'manifest.json'), JSON.stringify(manifest, null, 2));
    return { dir: dest, files: files.length, bytes };
}

// 이 등록(배치)의 원본 보관 정보. 없으면 null.
function readManifest(sigunguCode, batchId) {
    try { return JSON.parse(fs.readFileSync(path.join(batchDir(sigunguCode, batchId), 'manifest.json'), 'utf8')); } catch (e) { return null; }
}

const hasOriginals = (sigunguCode, batchId) => fs.existsSync(path.join(batchDir(sigunguCode, batchId), 'manifest.json'));

module.exports = { archiveOriginals, readManifest, hasOriginals, batchDir, ORIGINALS_ROOT };
