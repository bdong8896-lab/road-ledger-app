// local-portable 패키지(app/ 폴더)가 다 만들어진 뒤, build-package.ps1이 마지막 단계에서 부른다:
//   node build-integrity-manifest.js <app 폴더 경로>
// app/server 아래의 모든 .js·.sql 파일과 app/public-dist 전부를 지문 찍어 app/server/integrity.json에 넣는다
// (실제 지문 계산은 server/lib/integrity.js와 똑같은 방식 — 그 파일 주석 참고. 운영 서버에는 이 파일이
// 없으므로 변조 감지가 포터블 패키지에서만 작동한다).
const fs = require('fs');
const path = require('path');
const integrity = require(path.join(__dirname, '..', 'server', 'lib', 'integrity'));

const appRoot = process.argv[2];
if (!appRoot || !fs.existsSync(appRoot)) { console.error('사용법: node build-integrity-manifest.js <app 폴더 경로>'); process.exit(1); }

const SKIP_DIRS = new Set(['node_modules', 'logs', 'uploads', 'backups', 'tile-cache']);
function walk(dir, filter) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) continue;
            out.push(...walk(path.join(dir, entry.name), filter));
        } else if (filter(entry.name)) {
            out.push(path.join(dir, entry.name));
        }
    }
    return out;
}

const serverDir = path.join(appRoot, 'server');
const publicDistDir = path.join(appRoot, 'public-dist');
const files = [
    ...(fs.existsSync(serverDir) ? walk(serverDir, (n) => n.endsWith('.js') || n.endsWith('.sql')) : []),
    ...(fs.existsSync(publicDistDir) ? walk(publicDistDir, () => true) : []),
].map((abs) => path.relative(appRoot, abs).split(path.sep).join('/'));

if (!files.length) { console.error('보호 대상 파일을 찾지 못했습니다(app/server, app/public-dist 확인).'); process.exit(1); }

const manifest = integrity.buildManifest(appRoot, files);
fs.writeFileSync(path.join(serverDir, 'integrity.json'), JSON.stringify(manifest, null, 2));
console.log(`변조 감지 지문 생성: ${files.length}개 파일 -> ${path.join(serverDir, 'integrity.json')}`);
