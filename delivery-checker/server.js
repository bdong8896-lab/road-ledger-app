// 본 프로그램(도로대장 납품 검수)은 저작권법의 보호를 받습니다. 소유권자의 사전 동의 없는 복제·배포·수정·역분석을 금지합니다.
//
// 도로대장 납품 검수 프로그램 — 이 PC에서만 열리는 작은 웹 화면(127.0.0.1)이다. 서버/DB/로그인이 필요 없다.
// 실행: 검수프로그램.bat 더블클릭(브라우저가 자동으로 열린다) 또는  node delivery-checker/server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, exec } = require('child_process');
let AdmZip;
try { AdmZip = require('adm-zip'); } catch (e) { AdmZip = require('../server/node_modules/adm-zip'); }   // 패키지에서는 프로그램/node_modules, 개발 PC에서는 server/node_modules
const https = require('https');
const { inspect, defectsToCsv, buildLedger, buildSchemaDoc, schemaToCsv, buildResultWorkbook } = require('./checker');
const { buildMapData, mapFeatureInfo } = require('./mapData');
const license = require('./license');

const START_PORT = Number(process.env.CHECKER_PORT) || 8765;
const indexHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
const activateHtml = fs.readFileSync(path.join(__dirname, 'public', 'activate.html'));
const ledgerHtml = fs.readFileSync(path.join(__dirname, 'public', 'ledger.html'));
const mapHtml = fs.readFileSync(path.join(__dirname, 'public', 'map.html'));
// 지도 화면의 지도 라이브러리(OpenLayers) — 패키지에는 public/vendor 에, 개발 PC에서는 화면 폴더에 있다.
const findVendor = (name) => [path.join(__dirname, 'public', 'vendor', name), path.join(__dirname, '..', 'public', 'vendor', name)].find((p) => fs.existsSync(p));
const olLibPath = findVendor('ol.js');

// 브이월드 배경지도 키 — 패키지에는 vworld.json(만들 때 시스템 설정에서 넣음)에, 개발 PC에서는 시스템의 로컬 설정 파일에 있다.
// 키는 화면(브라우저)으로 보내지 않고, 이 프로그램이 타일을 대신 받아 온다(등록된 Referer를 실어서).
function readEnvFile(file) {
    const out = {};
    try {
        for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
            const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
            if (m) out[m[1]] = m[2];
        }
    } catch (e) { /* 파일 없음 */ }
    return out;
}
function loadVworld() {
    let apiKey = process.env.VWORLD_API_KEY || ''; let referer = process.env.VWORLD_REFERER || '';
    if (!apiKey) {
        try { const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'vworld.json'), 'utf8')); apiKey = j.apiKey || ''; referer = referer || j.referer || ''; } catch (e) { /* 없음 */ }
    }
    if (!apiKey) {
        const env = readEnvFile(path.join(__dirname, '..', 'local-portable', 'defaults.local.env'));
        apiKey = env.VWORLD_API_KEY || ''; referer = referer || env.VWORLD_REFERER || '';
    }
    return { apiKey, referer: referer || 'http://localhost/' };
}
const vworld = loadVworld();
const TILE_EXT = { Base: 'png', Satellite: 'jpeg', Hybrid: 'png' };
const TILE_PATH_RE = /^\/api\/vworld-tile\/(Base|Satellite|Hybrid)\/(\d{1,2})\/(\d{1,8})\/(\d{1,8})$/;
// 조서 화면이 엑셀을 표로 풀어 보여 주는 라이브러리(SheetJS) — 패키지에는 public/vendor 에, 개발 PC에서는 화면 폴더에 있다.
const xlsxLibPath = [path.join(__dirname, 'public', 'vendor', 'xlsx.full.min.js'), path.join(__dirname, '..', 'public', 'vendor', 'xlsx.full.min.js')].find((p) => fs.existsSync(p));
let last = null; // 마지막 검수 결과(CSV 다운로드용)
let busy = false;

function sendJson(res, status, obj) {
    const body = Buffer.from(JSON.stringify(obj));
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
    res.end(body);
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(e); } });
        req.on('error', reject);
    });
}

// 윈도우 기본 "폴더/파일 선택" 창을 띄워 경로를 받는다(이 PC에서 직접 고르므로 경로를 외워 칠 필요가 없다).
// - 보이지 않는 맨 앞 창(소유 창)을 먼저 띄워서, 선택 창이 브라우저 뒤에 숨어 안 보이는 일을 막는다.
// - 스크립트는 -EncodedCommand(UTF-16 base64)로 넘겨서 한글이 PC의 코드페이지에 상관없이 깨지지 않는다.
// - 실패하면(PowerShell 차단 등) 이유를 화면에 알려서, 경로를 직접 붙여넣도록 안내한다.
function buildPickScript(type, skipDialog) {
    const dialog = type === 'zip'
        ? `$d = New-Object System.Windows.Forms.OpenFileDialog; $d.Filter = 'ZIP (*.zip)|*.zip'; $d.Title = '납품 ZIP 파일 선택'; if ($d.ShowDialog($f) -eq 'OK') { $d.FileName }`
        : `$d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '납품 폴더(관리번호 폴더가 들어 있는 폴더) 선택'; if ($d.ShowDialog($f) -eq 'OK') { $d.SelectedPath }`;
    return [
        '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
        'Add-Type -AssemblyName System.Windows.Forms',
        '[System.Windows.Forms.Application]::EnableVisualStyles()',
        '$f = New-Object System.Windows.Forms.Form',
        "$f.TopMost = $true; $f.ShowInTaskbar = $false; $f.FormBorderStyle = 'None'; $f.Opacity = 0; $f.StartPosition = 'CenterScreen'",
        '$f.Show(); $f.Activate()',
        skipDialog ? "'TEST_OK'" : dialog,
        '$f.Close(); $f.Dispose()',
    ].join('; ');
}

function pickPath(type, skipDialog = false) {
    const script = buildPickScript(type, skipDialog);
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return new Promise((resolve, reject) => {
        let ps;
        try {
            ps = spawn(fs.existsSync(psExe) ? psExe : 'powershell.exe', ['-NoProfile', '-NoLogo', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true });
        } catch (e) { return reject(new Error('선택 창을 열 수 없습니다(PowerShell 실행 실패): ' + e.message)); }
        let out = '', err = '';
        ps.stdout.on('data', (d) => { out += d.toString('utf8'); });
        ps.stderr.on('data', (d) => { err += d.toString('utf8'); });
        ps.on('error', (e) => reject(new Error('선택 창을 열 수 없습니다(PowerShell 실행 실패): ' + e.message)));
        // 5분 안에 고르지 않으면 포기(선택 창이 어딘가에 남아 있어도 서버가 멈춰 있지 않게)
        const timer = setTimeout(() => { ps.kill(); reject(new Error('선택 창 응답이 없어 취소했습니다. 경로를 직접 입력해도 됩니다.')); }, 5 * 60 * 1000);
        ps.on('close', (code) => {
            clearTimeout(timer);
            if (!out.trim() && code !== 0) {
                return reject(new Error('선택 창을 열 수 없습니다' + (err ? ': ' + err.split('\n')[0].trim().slice(0, 160) : '') + ' — 경로를 직접 입력해 주세요.'));
            }
            resolve(out.trim());
        });
    });
}

const server = http.createServer(async (req, res) => {
    try {
        // 이 PC의 로컬 프로그램이라, 다른 웹사이트가 브라우저를 통해 몰래 요청을 보내는 것(교차 출처 요청, DNS 리바인딩)을 막는다:
        // 주소(Host)가 이 PC 주소가 아니거나, 출처(Origin)가 이 프로그램 화면이 아니면 거절한다.
        const host = String(req.headers.host || '');
        const hostName = host.split(':')[0];
        const origin = req.headers.origin;
        if ((hostName !== '127.0.0.1' && hostName !== 'localhost') || (origin && origin !== `http://${host}`)) {
            res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end('허용되지 않은 요청입니다.');
        }
        const url = new URL(req.url, 'http://localhost');

        // ---- 활성화 코드 확인 ----  다른 모든 화면·기능보다 먼저 확인한다. 서버·인터넷을 전혀 쓰지 않는다 — license.js 주석 참고.
        if (req.method === 'POST' && url.pathname === '/api/license/status') {
            return sendJson(res, 200, license.status());
        }
        if (req.method === 'POST' && url.pathname === '/api/license/unlock') {
            const { password } = await readBody(req);
            return sendJson(res, 200, license.unlock(password));
        }
        if (req.method === 'GET' && url.pathname === '/activate.html') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(activateHtml);
        }
        if (license.status().status !== 'ok') {
            // 활성화 코드가 확인되지 않은 PC — '/'도 검수 화면 대신 활성화 코드 화면을 보여주고, 그 밖의 모든 요청은 막는다.
            if (req.method === 'GET' && url.pathname === '/') {
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                return res.end(activateHtml);
            }
            res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({ error: '활성화 코드 확인이 필요합니다.' }));
        }

        if (req.method === 'GET' && url.pathname === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(indexHtml);
        }
        // 버전·패치노트 — changelog.json(최신이 맨 앞)을 그대로 돌려준다. 파일이 없거나 깨졌으면 빈 목록.
        if (req.method === 'GET' && url.pathname === '/api/changelog') {
            let list = [];
            try { const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'changelog.json'), 'utf8')); if (Array.isArray(j)) list = j; } catch (e) { /* 없음 */ }
            return sendJson(res, 200, list);
        }
        if (req.method === 'POST' && url.pathname === '/api/pick') {
            const { type } = await readBody(req);
            return sendJson(res, 200, { path: await pickPath(type === 'zip' ? 'zip' : 'folder') });
        }
        if (req.method === 'POST' && url.pathname === '/api/check') {
            if (busy) return sendJson(res, 409, { error: '이미 검수 중입니다. 끝난 뒤에 다시 시도하세요.' });
            const { path: p } = await readBody(req);
            if (!p) return sendJson(res, 400, { error: '검수할 폴더 또는 ZIP을 선택하세요.' });
            busy = true;
            try {
                const result = await inspect(String(p).trim().replace(/^"|"$/g, ''));
                last = result;
                const { _allDefects, _parsed, ...forScreen } = result;
                return sendJson(res, 200, forScreen);
            } finally { busy = false; }
        }
        // ---- 도로대장 조서(검수한 납품 파일의 데이터로 만든 국토부 표준서식 엑셀) ----
        if (req.method === 'GET' && url.pathname === '/ledger.html') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(ledgerHtml);
        }
        if (req.method === 'GET' && url.pathname === '/vendor/xlsx.full.min.js') {
            if (!xlsxLibPath) { res.writeHead(404); return res.end('xlsx 라이브러리를 찾을 수 없습니다.'); }
            res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
            return res.end(fs.readFileSync(xlsxLibPath));
        }
        if (req.method === 'GET' && url.pathname === '/api/ledger.xlsx') {
            if (!last) return sendJson(res, 404, { error: '검수 결과가 없습니다. 먼저 검수를 실행하세요.' });
            const index = Number(url.searchParams.get('index'));
            if (!Number.isInteger(index) || !last.ledger[index]) return sendJson(res, 404, { error: '해당 구간을 찾을 수 없습니다.' });
            const { buffer, fileName } = await buildLedger(last, index);
            const headers = { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Length': buffer.length };
            if (url.searchParams.get('download')) headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`;
            res.writeHead(200, headers);
            return res.end(buffer);
        }
        if (req.method === 'GET' && url.pathname === '/api/ledger-all.zip') {
            if (!last) return sendJson(res, 404, { error: '검수 결과가 없습니다. 먼저 검수를 실행하세요.' });
            const zip = new AdmZip();
            const used = new Set();
            for (let i = 0; i < last.ledger.length; i++) {
                const { buffer, fileName } = await buildLedger(last, i);
                let name = fileName;
                if (used.has(name)) name = name.replace(/\.xlsx$/, `_${i + 1}.xlsx`);   // 같은 노선·구간 이름이 겹치면 번호를 붙인다
                used.add(name);
                zip.addFile(name, buffer);
            }
            const code = (last.deliveryCodes || []).slice(0, 3).join('_') || 'delivery';
            const name = `도로대장조서_검수용_${code}_${new Date().toISOString().slice(0, 10)}.zip`;
            const buf = zip.toBuffer();
            res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': buf.length, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` });
            return res.end(buf);
        }
        // ---- 도형 지도(납품 파일의 SHP 도형을 브이월드 배경지도 위에 보여 준다) ----
        if (req.method === 'GET' && url.pathname === '/map.html') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(mapHtml);
        }
        if (req.method === 'GET' && url.pathname === '/vendor/ol.js') {
            if (!olLibPath) { res.writeHead(404); return res.end('지도 라이브러리를 찾을 수 없습니다.'); }
            res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'max-age=86400' });
            return res.end(fs.readFileSync(olLibPath));
        }
        if (req.method === 'GET' && url.pathname === '/api/map-data') {
            if (!last) return sendJson(res, 404, { error: '검수 결과가 없습니다. 먼저 검수를 실행하세요.' });
            const data = buildMapData(last._parsed, Number(url.searchParams.get('index')));
            if (!data) return sendJson(res, 404, { error: '해당 구간을 찾을 수 없습니다.' });
            data.basemap = !!vworld.apiKey;   // 배경지도(브이월드) 사용 가능 여부 — 키 자체는 화면으로 보내지 않는다
            return sendJson(res, 200, data);
        }
        if (req.method === 'GET' && url.pathname === '/api/map-feature') {
            if (!last) return sendJson(res, 404, { error: '검수 결과가 없습니다.' });
            const info = mapFeatureInfo(last._parsed, Number(url.searchParams.get('index')), String(url.searchParams.get('layer') || ''), Number(url.searchParams.get('i')));
            return info ? sendJson(res, 200, info) : sendJson(res, 404, { error: '도형을 찾을 수 없습니다.' });
        }
        const tileMatch = req.method === 'GET' && TILE_PATH_RE.exec(url.pathname);
        if (tileMatch) {
            if (!vworld.apiKey) { res.writeHead(404); return res.end('브이월드 키가 설정되어 있지 않습니다.'); }
            const [, type, z, y, x] = tileMatch;
            const target = `https://api.vworld.kr/req/wmts/1.0.0/${vworld.apiKey}/${type}/${z}/${y}/${x}.${TILE_EXT[type]}`;
            const request = https.get(target, { headers: { Referer: vworld.referer }, timeout: 20000 }, (up) => {
                const headers = { 'Content-Type': up.headers['content-type'] || 'application/octet-stream' };
                for (const h of ['cache-control', 'expires', 'etag', 'last-modified', 'content-length']) if (up.headers[h]) headers[h] = up.headers[h];
                res.writeHead(up.statusCode, headers);
                up.pipe(res);
            });
            request.on('timeout', () => request.destroy(new Error('VWorld timeout')));
            request.on('error', () => { if (res.headersSent) return res.destroy(); res.writeHead(502); res.end('배경지도를 받지 못했습니다.'); });
            return;
        }
        // ---- 검사 기준 스키마(시설물 레이어별 필드 구성) 보기·내려받기 ----
        if (req.method === 'GET' && url.pathname === '/schema.html') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(fs.readFileSync(path.join(__dirname, 'public', 'schema.html')));
        }
        if (req.method === 'GET' && url.pathname === '/api/schema') return sendJson(res, 200, buildSchemaDoc());
        if (req.method === 'GET' && url.pathname === '/api/schema.csv') {
            const doc = buildSchemaDoc();
            const name = `검사기준_스키마_${String(doc.generatedAt || '').slice(0, 10)}.csv`;
            res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` });
            return res.end(schemaToCsv(doc));
        }
        if (req.method === 'GET' && url.pathname === '/api/result.xlsx') {
            if (!last) return sendJson(res, 404, { error: '검수 결과가 없습니다. 먼저 검수를 실행하세요.' });
            const buf = await buildResultWorkbook(last);
            const code = (last.deliveryCodes || []).slice(0, 3).join('_') || 'delivery';
            const name = `납품검수결과_${code}_${new Date().toISOString().slice(0, 10)}.xlsx`;
            res.writeHead(200, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Length': buf.length, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` });
            return res.end(buf);
        }
        if (req.method === 'GET' && url.pathname === '/api/defects.csv') {
            if (!last) { res.writeHead(404); return res.end('검수 결과가 없습니다.'); }
            const code = (last.deliveryCodes || []).slice(0, 3).join('_') || 'delivery';
            const name = `KRRIS사전검사_${code}_${new Date().toISOString().slice(0, 10)}.csv`;
            res.writeHead(200, {
                'Content-Type': 'text/csv; charset=utf-8',
                'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
            });
            return res.end(defectsToCsv(last._allDefects));
        }
        res.writeHead(404); res.end('Not found');
    } catch (e) {
        console.error('[검수 오류]', e);
        sendJson(res, 500, { error: e.message || '검수 중 오류가 발생했습니다.' });
    }
});

function listen(port, tries) {
    server.once('error', (e) => {
        if (e.code === 'EADDRINUSE' && tries > 0) listen(port + 1, tries - 1);
        else { console.error('시작 실패:', e.message); process.exit(1); }
    });
    // 127.0.0.1에만 열어서 같은 네트워크의 다른 PC에서는 접속할 수 없다.
    server.listen(port, '127.0.0.1', () => {
        const addr = `http://127.0.0.1:${port}/`;
        console.log('============================================');
        console.log(' 도로대장 납품 검수 프로그램');
        console.log(' 주소: ' + addr);
        console.log(' 이 창을 닫으면 프로그램이 종료됩니다.');
        console.log('============================================');
        if (!process.env.CHECKER_NO_OPEN) exec(`start "" "${addr}"`);
    });
}
listen(START_PORT, 10);
