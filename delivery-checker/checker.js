// 납품 폴더/ZIP 검수(일괄등록 검수와 같은 검사)를 DB·서버 없이 실행한다.
// 파싱·검사 코드는 서버와 같은 server/lib/*를 그대로 쓴다 — 그래서 여기서 통과한 납품은 서버 일괄등록 검수에서도
// 같은 결과가 나온다. DB가 필요한 부분(테이블 컬럼 정보)만 schema-snapshot.json으로 대신한다.
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseDelivery, krrisDefectRows, setTableColumnProvider, publicIntegrity } = require('../server/lib/bulkImportParse');
const { parseSectorShpFiles, makeSectorResolver } = require('../server/lib/bulkImportSectors');
const { findFacilityAttachments, findDrawingFiles, findLooseDrawingFiles, checkFileIntegrity } = require('../server/lib/bulkImportAttachments');
const { detectRankNameHints } = require('../server/lib/bulkImportRank');
const { parseDrawingFilename } = require('../server/lib/routeFileNaming');
const { collectCandidates, buildDrawingPlan, mismatchMessage } = require('../server/lib/looseDrawingPlan');
const { checkDelivery } = require('../server/lib/deliveryGeometryChecks');
const { buildSectorLineLookup, suggestGroupsByGeometry } = require('../server/lib/looseDrawingGeom');
const { openZip, extractZipStreaming, STREAM_ZIP_MIN_BYTES } = require('../server/lib/zipOpen');
const { listLedgerSections, buildLedgerWorkbook } = require('../server/lib/ledgerFromDelivery');
const snapshot = require('./schema-snapshot.json');

// 관리기관(MCO) 코드 → 이름(조서의 관리기관 칸). 패키지에는 data 폴더에, 개발 PC에서는 화면 폴더(public/data)에 있다.
let mcoList = null;
function mcoNameOf(code) {
    if (!mcoList) {
        mcoList = [];
        for (const p of [path.join(__dirname, 'data', 'managing_agencies.json'), path.join(__dirname, '..', 'public', 'data', 'managing_agencies.json')]) {
            try { mcoList = JSON.parse(fs.readFileSync(p, 'utf8')); break; } catch (e) { /* 다음 후보 */ }
        }
    }
    const found = mcoList.find((a) => a.code === code);
    return found ? found.name : null;
}

// 검수한 납품 파일의 도로대장 조서(엑셀). result = inspect() 결과, index = result.ledger 목록의 순번.
// 서버의 조서와 같은 서식 코드를 쓰며, 이번 납품 파일에 든 데이터만으로 만든다.
async function buildLedger(result, index) {
    const wb = buildLedgerWorkbook(result._parsed, index, mcoNameOf);
    if (!wb) return null;
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    return { buffer, fileName: result.ledger[index].fileName };
}

setTableColumnProvider(async (table) => {
    const t = snapshot.tables[table];
    if (!t) throw new Error(`검수 프로그램의 스키마 정보에 ${table} 테이블이 없습니다(schema-snapshot.json을 다시 만드세요).`);
    return { columns: new Set(t.columns), requiredNoDefault: new Set(t.required) };
});

const ATTACHMENT_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.pdf']);
// 구조물도면·표지사진을 두는 구조물 레이어(2024 도로대장 작성지침 표 2.17): 교량, 입체교차로, 터널, 지하보도, 보도육교, 고가도로, 지하차도
const STRUCTURE_LAYER_CODES = new Set(['A0070000', 'A0100000', 'A0110020', 'A9093353', 'A0063321', 'A0093351', 'A0093352']);
// 납품 관행상 시설물마다 사진이 붙는 레이어 — 서버에 쌓인 사진 기록(gov_facility_files)에서 시설물 대비 사진이 80% 이상인 레이어.
// 표지사진(23.표지)만 작성지침 §5.2.3이 정한 필수이고, 나머지는 지침이 요구하지는 않지만 업체가 늘 붙여 온 것이다.
// 이 레이어에 시설물이 있는데 사진이 한 장도 없으면(한 레이어를 통째로 빠뜨린 경우) 경고한다.
const PHOTO_USUAL_TABLES = ['gov_sign', 'gov_side', 'gov_street_light', 'gov_street_tree', 'gov_box_pipe', 'gov_defence', 'gov_speed_hump', 'gov_wall', 'gov_signal_lamp', 'gov_median_strip', 'gov_bridge', 'gov_pathway'];
const PHOTO_USUAL_CODES = new Set(Object.entries(require('../server/lib/govLayerMap').GOV_LAYER_MAP).filter(([, v]) => PHOTO_USUAL_TABLES.includes(v.table)).map(([k]) => k));
const LIST_LIMIT = 300; // 화면에 보여줄 목록 개수 상한(전체는 CSV)

function csvCell(v) {
    const s = String(v ?? '');
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// 결함 전체 목록 CSV(엑셀에서 한글이 안 깨지게 BOM 포함). 서버의 KRRIS 사전검사 CSV와 같은 열이다.
function defectsToCsv(defects) {
    const lines = [['검사항목', '레이어코드', '레이어', '대상ID', '파일', '행', '필드', '필드명', '내용'].map(csvCell).join(',')];
    for (const r of defects) {
        lines.push([r.check, r.code, r.layer, r.pk, r.file, r.row, r.field, r.label, r.detail].map(csvCell).join(','));
    }
    return '﻿' + lines.join('\r\n') + '\r\n';
}

// ZIP이면 임시 폴더에 풀고, 폴더면 그대로 쓴다. 정리할 폴더(cleanupDir)를 함께 돌려준다.
async function prepareInput(inputPath) {
    if (!fs.existsSync(inputPath)) throw new Error('경로를 찾을 수 없습니다: ' + inputPath);
    const stat = fs.statSync(inputPath);
    if (stat.isDirectory()) return { dir: inputPath, cleanupDir: null, kind: 'folder' };
    if (!/\.zip$/i.test(inputPath)) throw new Error('폴더 또는 ZIP 파일만 검수할 수 있습니다.');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'road-ledger-checker-'));
    try {
        // 1GB 넘는 ZIP은 통째로 메모리에 올리지 않고 하나씩 풀어낸다(adm-zip은 2GB 넘는 ZIP을 못 연다)
        if (stat.size >= STREAM_ZIP_MIN_BYTES) await extractZipStreaming(inputPath, tmp);
        else openZip(inputPath).extractAllTo(tmp, true);
    } catch (e) {
        fs.rmSync(tmp, { recursive: true, force: true });
        throw new Error('ZIP을 풀 수 없습니다: ' + e.message);
    }
    return { dir: tmp, cleanupDir: tmp, kind: 'zip' };
}

async function inspect(inputPath, onStep = () => {}) {
    const started = Date.now();
    onStep('압축 해제/폴더 확인');
    const { dir, cleanupDir, kind } = await prepareInput(inputPath);
    try {
        onStep('레이어 파일(DBF/SHP) 검사');
        const parsed = await parseDelivery(dir);

        onStep('500m 구간 SHP 확인');
        const sectors = parseSectorShpFiles(dir);

        onStep('사진·보고서 연결 확인');
        const pkSet = new Set();
        for (const l of parsed.layers) {
            for (const rec of l.newRecords) {
                const pk = rec.row[l.pkColumn];
                if (pk) pkSet.add(String(pk));
            }
        }
        const attFiles = findFacilityAttachments(dir);
        const attUnmatched = [];
        let attMatched = 0;
        for (const f of attFiles) {
            const base = path.basename(f);
            const ext = path.extname(base).toLowerCase();
            if (ATTACHMENT_EXTS.has(ext) && pkSet.has(base.slice(0, base.length - ext.length))) attMatched++;
            else attUnmatched.push({ name: base, reason: ATTACHMENT_EXTS.has(ext) ? '같은 이름(ID)의 시설물이 이번 납품에 없음' : '지원하지 않는 파일 형식' });
        }

        // 반대 방향 점검: 시설물(RDID)은 있는데 같은 이름의 사진·보고서가 없는 경우. 사진·보고서가 하나라도 들어 있는 납품에서만 본다
        // (서버 폴더로 따로 올리는 납품은 파일이 없는 것이 정상). 사진이 한 장도 없는 레이어(측점·도로구역 등 사진을 두지 않는 종류)는
        // 빠진 것으로 보지 않고, 사진을 둔 레이어에서 빠진 시설물과 구조물 레이어(교량·터널 등, 구조물도면·표지사진 대상)만 알린다.
        const attachedKeys = new Set();
        for (const f of attFiles) {
            const b = path.basename(f); const e = path.extname(b).toLowerCase();
            if (ATTACHMENT_EXTS.has(e)) attachedKeys.add(b.slice(0, b.length - e.length));
        }
        const missingByLayer = [];
        const missingAll = [];
        {
            for (const l of parsed.layers) {
                const ids = [...new Set(l.newRecords.map((rec) => rec.row[l.pkColumn]).filter(Boolean).map(String))];
                if (!ids.length) continue;
                const missing = ids.filter((id) => !attachedKeys.has(id));
                const isStructure = STRUCTURE_LAYER_CODES.has(l.code) || PHOTO_USUAL_CODES.has(l.code);
                const photoManaged = missing.length < ids.length; // 한 건이라도 사진이 있으면 사진을 두는 레이어
                if (!missing.length || !(photoManaged || isStructure)) continue;
                missingByLayer.push({ code: l.code, name: l.koreanName, total: ids.length, withFile: ids.length - missing.length, missing: missing.length, structure: isStructure, ids: missing.slice(0, 50) });
                missing.forEach((id) => missingAll.push({ code: l.code, layer: l.koreanName, id }));
            }
        }

        onStep('도면 확인');
        const etcDrawingPaths = findDrawingFiles(dir);
        const etcDrawings = etcDrawingPaths.map((f) => path.basename(f));
        // 구간 도면(500_P/500_Y/500_U, CONT)을 어느 구간에 붙일지는 서버 일괄등록과 같은 계산(buildDrawingPlan)을 쓴다.
        // 도면 파일명에는 구간이 2자리(01)뿐이라 001과 101(농어촌도로 중복 순번)을 구분하지 못한다 — 예전에는 "01"을 001로만 보고
        // 101 구간의 도면을 "다른 노선"으로 잘못 알렸다. 구간번호 끝 두 자리로 후보를 찾고, 관리번호 폴더 안의 도면은 그 구간으로 확정한다.
        const packageSections = parsed.sectionRecords.map((sr) => ({
            routeNo: sr.row.road_no, sect: sr.row.sect, name: sr.row.road_name, root: sr.deliveryRoot,
        }));
        const drawingPlan = buildDrawingPlan({
            extractDir: dir,
            candidates: collectCandidates({ packageSections, dbSections: [], extractDir: dir }),
            choices: {},
        });
        const folderMismatches = drawingPlan.mismatches;
        const sectName = new Map(packageSections.map((s) => [`${Number(s.routeNo)}|${String(s.sect).padStart(3, '0')}`, s.name || '']));
        const looseDrawings = drawingPlan.items.map((it) => {
            const base = it.name;
            const p = parseDrawingFilename(base);
            if (!p) return { name: base, status: 'unrecognized', note: '파일명에서 노선·구간을 알 수 없음 — 도면 업로드에서 노선을 골라 올려야 합니다' };
            const common = { name: base, routeNo: p.routeNo, category: p.category };
            if (it.sectOverride) {
                const nm = sectName.get(`${Number(p.routeNo)}|${it.sectOverride}`);
                const moved = it.sectOverride !== p.sect;
                return {
                    ...common, sect: it.sectOverride, status: 'in-package',
                    note: `이번 납품의 ${Number(p.routeNo)}-${it.sectOverride}${nm ? ' ' + nm : ''}${moved ? ` (파일명의 구간 ${p.sect.slice(-2)} → ${it.sectOverride})` : ''}`,
                };
            }
            if (it.groupKey) {
                return {
                    ...common, sect: p.sect, status: 'ambiguous',
                    note: '붙일 후보 구간이 둘 이상입니다 — 서버 일괄등록 확인 화면에서 구간을 고르거나, 도면을 관리번호 폴더 안에 넣어 올리세요',
                };
            }
            return { ...common, sect: p.sect, status: 'other-route', note: '이번 납품에 없는 노선 — 서버에 이미 등록된 노선이어야 붙습니다' };
        });

        // 사진·보고서·도면 파일 자체가 온전한지(0바이트, 확장자와 내용 불일치, 끊긴 파일)
        onStep('파일 손상 확인');
        const fileCheck = checkFileIntegrity([...attFiles, ...etcDrawingPaths, ...findLooseDrawingFiles(dir)]);

        const defects = krrisDefectRows(parsed);
        const rankHints = detectRankNameHints(parsed.sectionRecords);

        const layers = parsed.layers.map((l) => ({
            code: l.code, name: l.koreanName, table: l.table,
            newCount: l.newRecords.length, deleteCount: l.deleteRecords.length,
            epsg: l.crs && l.crs.matched ? l.crs.epsg : null,
            crsLabel: l.crs ? (l.crs.matched ? l.crs.label : '인식 못함') : (l.hasShp ? '.prj 없음' : '-'),
            geomType: l.geomType || null, hasShp: l.hasShp,
            posIssue: l.posIssues && l.posIssues.length ? { files: l.posIssues.length, actualEpsg: l.posIssues[0].actualEpsg } : null,
            extraFields: l.fieldMatch.extraInDbf, missingFields: l.fieldMatch.missingInDbf, missingRequired: l.fieldMatch.missingRequired,
            skippedWrongSchema: l.skippedWrongSchema || 0,
            nnCount: l.nnDefects.length,
            codeCount: l.codeTotal,
            warnings: l.warnings,
        }));

        // ---- 종합 판정 ----
        const errors = [];
        const warns = [];
        parsed.blockingWarnings.forEach((w) => errors.push(w));
        // 파일명 형식이 달라 읽히지 않은 레이어 파일 — 표준 레이어코드의 오타로 보이면 오류(그 레이어가 등록되지 않음), 그 외는 경고
        parsed.ignoredLayerFiles.forEach((g) => (g.suggestion ? errors : warns).push(g.message));
        // 납품 데이터 점검 — ID 중복·신규/삭제 충돌·UTF-8 한글은 오류, 도형 종류·관리번호 불일치·깨진 글자는 경고
        parsed.integrity.messages.errors.forEach((m) => errors.push(m));
        parsed.integrity.messages.warnings.forEach((m) => warns.push(m));
        if (fileCheck.brokenTotal) warns.push(`열리지 않거나 손상된 것으로 보이는 사진·보고서·도면 ${fileCheck.brokenTotal}건 (0바이트·형식 불일치·끊긴 파일)`);
        layers.forEach((l) => {
            if (l.missingRequired.length) errors.push(`${l.code} ${l.name}: 필수 필드가 DBF에 없습니다 — ${l.missingRequired.join(', ')}`);
            if (l.skippedWrongSchema) errors.push(`${l.code} ${l.name}: 다른 레이어의 속성표가 들어 있어 ${l.skippedWrongSchema}건은 등록되지 않습니다`);
        });
        const nullDefects = defects.filter((d) => d.detail.startsWith('값 없음(숫자)')).length;
        if (nullDefects) errors.push(`필수 숫자 항목이 비어 등록되지 않는 레코드 ${nullDefects}건`);
        const crsPos = parsed.krris.crs.filter((c) => c.status === 'position');
        if (crsPos.length) {
            const actual = [...new Set(crsPos.map((c) => c.actualEpsg || '판별 불가'))].join(', ');
            errors.push(`.prj는 맞게 적혀 있는데 SHP 안의 좌표값이 그 좌표계 값이 아닌 레이어 ${crsPos.length}개 (실제 좌표계: ${actual}) — 파일 ${crsPos.reduce((s, c) => s + c.fileCount, 0)}개. 이대로 제출하면 위치가 어긋나 반려됩니다. EPSG:5179로 변환해 다시 저장하세요`);
        }
        const crsOther = parsed.krris.crs.filter((c) => c.status !== 'position');
        if (crsOther.length) warns.push(`좌표계가 EPSG:5179가 아닌 레이어 ${crsOther.length}개 (KRRIS 제출 기준 미충족)`);
        const emptyDefects = defects.filter((d) => d.check.startsWith('M-1') && d.detail === '빈 값').length;
        if (emptyDefects) warns.push(`필수 항목 빈 값 ${emptyDefects}건 (KRRIS에서 결함으로 지적됨)`);
        if (parsed.krris.codesTotal) warns.push(`코드표에 없는 코드 값 ${parsed.krris.codesTotal}건 (V-1 — 등록은 되지만 원본 확인 필요)`);
        if (layers.some((l) => l.extraFields.length)) warns.push('DBF에 저장 스키마에 없는 필드가 있는 레이어가 있습니다(무시하고 저장됨)');
        if (attUnmatched.length) warns.push(`시설물과 연결되지 않는 사진/보고서 ${attUnmatched.length}건`);
        if (missingAll.length) {
            const top = missingByLayer.slice().sort((a, b) => b.missing - a.missing).slice(0, 5)
                .map((m) => `${m.name} ${m.missing}/${m.total}건${m.withFile === 0 ? '(사진 없음)' : ''}`).join(', ');
            warns.push(`사진·보고서가 연결되지 않은 시설물 ${missingAll.length}건 — ${top}${missingByLayer.length > 5 ? ' 외' : ''} (파일 이름이 시설물 ID와 같아야 연결됩니다)`);
        }
        folderMismatches.forEach((g) => warns.push(mismatchMessage(g)));
        // 500m 구간 SHP가 이번 납품의 어느 구간에 붙는지 — 서버 일괄등록과 같은 규칙(makeSectorResolver). 붙지 못한 조각은 등록되지 않아
        // 지도에서 그 구간의 500m 도면을 맞출 기준선이 없어진다(도면이 엉뚱한 위치에 겹쳐 보인다).
        const rootGroups = new Map();
        for (const sr of parsed.sectionRecords) {
            if (!sr.deliveryRoot) continue;
            if (!rootGroups.has(sr.deliveryRoot)) rootGroups.set(sr.deliveryRoot, []);
            rootGroups.get(sr.deliveryRoot).push(sr);
        }
        const resolveSector = makeSectorResolver([...rootGroups].map(([root, sections]) => ({ root, sections })), dir);
        const sectorKeys = new Set(parsed.sectionRecords.map((sr) => `${sr.row.road_no}|${String(sr.row.sect).padStart(3, '0')}`));
        // 500m 구간 SHP를 읽다가 건너뛴 레코드(SECT 빈값, 지오메트리 없음, 좌표계 문제 등)도 경고로 올린다 — 예전에는 SHP 카드에만 보여 판정에 안 잡혔다.
        {
            const groups = new Map();
            for (const w of sectors.warnings) {
                const key = w.replace(/\d+번 레코드/, 'N번 레코드');
                const g = groups.get(key) || { n: 0 };
                g.n++; groups.set(key, g);
            }
            for (const [key, g] of [...groups].slice(0, 5)) {
                if (!/건너뜁니다/.test(key)) continue;
                warns.push(g.n > 1 ? `500m 구간 SHP ${key.replace('N번 레코드:', `레코드 ${g.n}건:`)}` : `500m 구간 SHP ${key.replace('N번 레코드', '레코드')}`);
            }
        }
        const sectorUnlinked = sectors.records.filter((rec) => {
            const t = resolveSector(rec);
            return !sectorKeys.has(`${t.roadNo}|${t.sect}`);
        });
        if (sectorUnlinked.length) {
            const names = [...new Set(sectorUnlinked.map((r) => `${r.shpName} (노선 ${r.roadNo}, 구간 ${r.sectRaw})`))].slice(0, 5);
            warns.push(`500m 구간 SHP ${sectorUnlinked.length}건이 이번 납품의 어느 구간과도 연결되지 않습니다 — 서버에 이미 있는 구간이 아니면 등록되지 않고 도면 위치 맞춤 기준선이 없어집니다: ${names.join(', ')}`);
        }
        // ---- 관리번호 앞 5자리(관리기관 코드) 일관성 ----
        {
            const codes = [...new Set(parsed.sectionRecords.map((sr) => String(sr.deliveryCode || '')).filter((c) => /^\d{15}$/.test(c)))];
            if (codes.length > 1) {
                const cnt = new Map();
                codes.forEach((c) => cnt.set(c.slice(0, 5), (cnt.get(c.slice(0, 5)) || 0) + 1));
                const main = [...cnt.entries()].sort((a, b) => b[1] - a[1])[0][0];
                const odd = codes.filter((c) => c.slice(0, 5) !== main);
                if (odd.length) warns.push(`관리번호 앞 5자리(관리기관 코드)가 나머지 구간(${main})과 다른 구간이 있습니다: ${odd.slice(0, 5).join(', ')} — 자리를 바꿔 쓴 오타일 수 있습니다(등록은 되지만 관리번호로 찾을 때 엇갈립니다)`);
            }
        }
        // ---- 구간 전체 도면 점검 ----
        // 납품 폴더(관리번호 폴더)마다 ETC 안에 구간 전체 도면(TOP, 지도 "용지도" 탭의 지적·용지 도면)이 있어야 한다 — 이미 등록된 2차 납품 구간은 모두 갖고 있다.
        // 노선·구간 전체 평면도(CONT, SE{노선4}{구간2}…)는 납품에 한 구간이라도 있으면 모든 구간에 있어야 한다.
        {
            const sep = path.sep;
            const etcResolved = etcDrawingPaths.map((f) => path.resolve(f));
            const noTop = [];
            for (const [root, secs] of rootGroups) {
                const rr = path.resolve(root) + sep;
                if (!etcResolved.some((f) => f.startsWith(rr))) secs.forEach((sr) => noTop.push(`${sr.row.road_no}-${String(sr.row.sect).padStart(3, '0')}${sr.row.road_name ? ' ' + sr.row.road_name : ''}`));
            }
            if (noTop.length) warns.push(`구간 전체 도면(ETC 폴더의 TOP 도면 — 지도의 '용지도' 탭에 보이는 전체 도면)이 없는 구간 ${noTop.length}개: ${noTop.slice(0, 6).join(', ')}${noTop.length > 6 ? ' 외' : ''}`);
            const contKeys = new Set(looseDrawings.filter((d) => /^SE/i.test(d.name)).map((d) => `${Number(d.routeNo)}|${String(d.sect || '').slice(-2)}`));
            if (contKeys.size) {
                const noCont = [];
                for (const sr of parsed.sectionRecords) {
                    if (!contKeys.has(`${Number(sr.row.road_no)}|${String(sr.row.sect).padStart(3, '0').slice(-2)}`)) noCont.push(`${sr.row.road_no}-${String(sr.row.sect).padStart(3, '0')}${sr.row.road_name ? ' ' + sr.row.road_name : ''}`);
                }
                if (noCont.length) warns.push(`노선·구간 전체 평면도(CONT 폴더의 SE… 도면)가 없는 구간 ${noCont.length}개: ${noCont.slice(0, 6).join(', ')}${noCont.length > 6 ? ' 외' : ''}`);
            }
        }
        // ---- 위치·완전성 점검(lib/deliveryGeometryChecks.js) ----
        onStep('구간·도면 위치 확인');
        const sectionsForCheck = parsed.sectionRecords.map((sr) => ({
            routeNo: sr.row.road_no, sect: String(sr.row.sect).padStart(3, '0'), name: sr.row.road_name || '', lengthM: Number(sr.row.lenth) || 0, geom: sr.geom,
        }));
        const sectorsForCheck = sectors.records.map((rec) => { const t = resolveSector(rec); return { routeNo: t.roadNo, sect: t.sect, sectSt: rec.sectSt, sectEd: rec.sectEd, sectLen: rec.sectLen, geom: rec.geom }; })
            .filter((r) => sectorKeys.has(`${r.routeNo}|${r.sect}`));
        // 붙일 구간이 둘 이상인 도면은 도면 안 도로 중심선을 후보 구간의 500m 선에 겹쳐 보고 맞는 구간을 고른다(서버 일괄등록 확인 화면과 같은 판정).
        let geomResolved = 0;
        if (drawingPlan.groups.some((g) => !g.suggested) && sectorsForCheck.length) {
            const lineOf = buildSectorLineLookup([], sectorsForCheck.map((r) => ({ roadNo: r.routeNo, sect: r.sect, sectSt: r.sectSt, geom: r.geom })));
            suggestGroupsByGeometry(drawingPlan.groups, lineOf);
            drawingPlan.items.forEach((it, i) => {
                if (!it.groupKey) return;
                const g = drawingPlan.groups.find((x) => x.key === it.groupKey);
                if (!g || !g.suggested || g.suggestedBy !== 'geometry') return;
                const ld = looseDrawings[i];
                const nm = sectName.get(`${Number(ld.routeNo)}|${g.suggested}`);
                it.sectOverride = g.suggested; delete it.skip; delete it.reason;
                looseDrawings[i] = { ...ld, sect: g.suggested, status: 'in-package', note: `이번 납품의 ${Number(ld.routeNo)}-${g.suggested}${nm ? ' ' + nm : ''} (도면 위치로 확인)` };
                geomResolved++;
            });
        }
        const ambiguous = looseDrawings.filter((d) => d.status === 'ambiguous').length;
        if (ambiguous) warns.push(`붙일 구간이 둘 이상이고 도면 위치로도 가려내지 못해 서버 일괄등록 확인 화면에서 구간을 골라야 하는 구간 도면 ${ambiguous}건`);
        const drawingsForCheck = [];
        drawingPlan.items.forEach((it, i) => {
            const ld = looseDrawings[i];
            if (it.sectOverride && ld.routeNo && !it.skip) drawingsForCheck.push({ path: it.path, name: it.name, routeNo: ld.routeNo, sect: it.sectOverride });
        });
        const geo = checkDelivery({ sections: sectionsForCheck, sectors: sectorsForCheck, drawings: drawingsForCheck });
        geo.sectionLine.forEach((x) => warns.push(x.message));
        const posBySection = new Map();
        for (const x of geo.sectorPosition) { if (!posBySection.has(x.section)) posBySection.set(x.section, []); posBySection.get(x.section).push(x.message); }
        for (const msgs of posBySection.values()) { msgs.slice(0, 3).forEach((m) => warns.push(m)); if (msgs.length > 3) warns.push(`${msgs[0].split(':')[0]}: 같은 구간에서 ${msgs.length - 3}건이 더 있습니다(결과 화면 목록 참고).`); }
        geo.completeness.slice(0, 20).forEach((x) => warns.push(x.message));
        if (geo.completeness.length > 20) warns.push(`그 밖에 구간·도면 완전성 점검에서 ${geo.completeness.length - 20}건이 더 있습니다(결과 화면 목록 참고).`);
        const fit = geo.drawingFit;
        const fitPos = fit.bad.filter((b) => b.kind !== 'scale');
        const fitScale = fit.bad.filter((b) => b.kind === 'scale');
        if (fitPos.length) warns.push(`구간의 500m 선과 위치가 맞지 않는 500m 도면 ${fitPos.length}건 (예: ${fitPos.slice(0, 3).map((b) => `${b.name} → ${b.section}`).join(', ')})`);
        if (fitScale.length) warns.push(`500m 선과 모양은 맞지만 도면 크기가 달라 지도 겹쳐 보기 맞춤 한도(±5%)를 넘는 500m 도면 ${fitScale.length}건 (예: ${fitScale.slice(0, 3).map((b) => `${b.name} ${b.section} 배율 ${b.scale}`).join(', ')})`);
        if (fit.elsewhere.length) warns.push(`붙은 구간이 아니라 같은 노선의 다른 구간 위치에 맞는 500m 도면 ${fit.elsewhere.length}건 (예: ${fit.elsewhere.slice(0, 3).map((b) => `${b.name}: ${b.section} → ${b.elsewhere}구간`).join(', ')})`);
        if (fit.short.length) warns.push(`도면 안 도로 중심선이 500m 선보다 5% 넘게 짧게 그려진 500m 도면 ${fit.short.length}건 — 위치는 맞고 지도에는 구간 선의 알맞은 자리에 앉지만 양 끝이 잘린 도면입니다 (예: ${fit.short.slice(0, 3).map((b) => `${b.name} ${b.shortM}m 짧음`).join(', ')})`);
        if (fit.noSector) warns.push(`500m 구간 선이 없어 위치를 확인하지 못한 500m 도면 ${fit.noSector}건`);
        const unrecog = looseDrawings.filter((d) => d.status === 'unrecognized').length;
        if (unrecog) warns.push(`파일명으로 노선을 알 수 없는 구간 도면 ${unrecog}건`);
        if (!layers.length) {
            // 도면만 담은 납품(500_P/CONT 등)은 레이어가 없는 게 정상이라 오류로 보지 않는다.
            if (looseDrawings.length || etcDrawings.length) warns.push('레이어 파일이 없는 도면 전용 납품입니다 — 도면이 붙을 노선·구간은 서버에 이미 등록돼 있어야 합니다.');
            else errors.push('국토부 표준 레이어 파일({관리번호}_{레이어코드}_N.dbf)을 찾지 못했습니다.');
        }
        const verdict = errors.length ? 'error' : warns.length ? 'warn' : 'ok';

        return {
            input: { path: inputPath, kind },
            elapsedMs: Date.now() - started,
            schemaGeneratedAt: snapshot.generatedAt,
            verdict, errors, warnings: warns,
            deliveryCodes: parsed.deliveryCodes,
            sectionCount: parsed.sectionRecords.length,
            unknownLayerCodes: parsed.unknownLayerCodes,
            ignoredLayerFiles: parsed.ignoredLayerFiles,
            integrity: publicIntegrity(parsed.integrity),
            ledger: listLedgerSections(parsed),   // 조서를 볼 수 있는 구간 목록(조서 자체는 요청할 때 만든다)
            fileCheck,
            totalNew: layers.reduce((s, l) => s + l.newCount, 0),
            totalDelete: layers.reduce((s, l) => s + l.deleteCount, 0),
            layers,
            krris: { requiredEpsg: parsed.krris.requiredEpsg, crs: parsed.krris.crs, nn: parsed.krris.nn, nnTotal: parsed.krris.nnTotal, codes: parsed.krris.codes, codesTotal: parsed.krris.codesTotal },
            defectTotal: defects.length,
            // 화면 목록은 검사 항목(C-1/M-1/V-1)별로 앞 LIST_LIMIT건씩 — 한 항목이 많아도 다른 항목이 가려지지 않게 한다
            defects: ['C-1', 'M-1', 'V-1'].flatMap((c) => defects.filter((d) => d.check.startsWith(c)).slice(0, LIST_LIMIT)),
            sectors: { count: sectors.records.length, warnings: sectors.warnings, unlinked: sectorUnlinked.length },
            attachments: { total: attFiles.length, matched: attMatched, unmatchedTotal: attUnmatched.length, unmatched: attUnmatched.slice(0, LIST_LIMIT),
                missingTotal: missingAll.length, missingLayers: missingByLayer },
            drawings: { etc: etcDrawings.length, etcNames: etcDrawings.slice(0, LIST_LIMIT), loose: looseDrawings.slice(0, LIST_LIMIT), looseTotal: looseDrawings.length,
                looseMismatchTotal: folderMismatches.reduce((n, g) => n + g.count, 0),
                looseByStatus: looseDrawings.reduce((m, d) => { m[d.status] = (m[d.status] || 0) + 1; return m; }, {}) },
            geometry: { sectionLine: geo.sectionLine, sectorPosition: geo.sectorPosition, completeness: geo.completeness, drawingFit: { checked: fit.checked, ok: fit.ok, noSector: fit.noSector, noCenterline: fit.noCenterline, bad: fit.bad.slice(0, LIST_LIMIT), elsewhere: fit.elsewhere.slice(0, LIST_LIMIT), short: fit.short.slice(0, LIST_LIMIT) }, geometryResolvedDrawings: geomResolved },
            rankHints,
            // CSV용 전체 목록·조서용 원본 레코드(화면 JSON에는 싣지 않는다)
            _allDefects: defects,
            _missingAll: missingAll,
            _parsed: parsed,
        };
    } finally {
        if (cleanupDir) fs.rmSync(cleanupDir, { recursive: true, force: true });
    }
}

// 검수 결과를 엑셀 한 파일로 — 결과 화면의 오류·경고와, 화면에는 앞부분만 보이는 목록의 전체를 시트별로 담는다.
// 결함·사진 누락이 하나도 없어도 만들어진다(종합 시트에 판정만 있어도 업체에 그대로 전달할 수 있게).
async function buildResultWorkbook(result) {
    let ExcelJS;
    try { ExcelJS = require('exceljs'); } catch (e) { ExcelJS = require('../server/node_modules/exceljs'); }
    const wb = new ExcelJS.Workbook();
    const flat = (o) => Object.entries(o || {}).filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object').map(([k, v]) => `${k}=${v}`).join(', ');
    const sheet = (name, head, rows, widths) => {
        const ws = wb.addWorksheet(name);
        ws.addRow(head).font = { bold: true };
        ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF5' } };
        rows.forEach((r) => ws.addRow(r));
        ws.views = [{ state: 'frozen', ySplit: 1 }];
        ws.columns.forEach((c, i) => { c.width = widths[i] || 14; c.alignment = { vertical: 'top', wrapText: true }; });
        if (rows.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: head.length } };
        return ws;
    };
    const VERDICT_TEXT = { ok: '문제 없음', warn: '등록은 가능하지만 확인할 항목이 있음', error: '등록할 수 없거나 일부가 등록되지 않는 문제가 있음' };
    // 1) 종합
    const sum = [
        ['판정', VERDICT_TEXT[result.verdict] || result.verdict, ''],
        ['검수한 파일', result.input && result.input.path, ''],
        ['검수 일시', new Date().toLocaleString('ko-KR'), ''],
        ['납품 폴더(구간) 수', (result.deliveryCodes || []).length, ''],
        ['레이어 수', result.layers.length, ''],
        ['신규 / 삭제 건수', `${result.totalNew} / ${result.totalDelete}`, ''],
        ['오류', result.errors.length, ''],
        ['경고', result.warnings.length, ''],
        ['KRRIS 결함 등', result.defectTotal, ''],
    ];
    result.errors.forEach((m, i) => sum.push(['오류 ' + (i + 1), '오류', m]));
    result.warnings.forEach((m, i) => sum.push(['경고 ' + (i + 1), '경고', m]));
    sheet('종합', ['항목', '값/구분', '내용'], sum, [18, 40, 110]);
    // 2) 구간별 요약
    sheet('구간별 요약', ['관리번호', '노선', '노선번호', '구간', '총괄(A0020000)', '레이어 수', '신규', '삭제', '필수값 빈칸', '코드표 외', 'ID 중복', '도형 종류', '인코딩', '관리번호 불일치', '위치 이탈'],
        (result.integrity.sections || []).map((x) => [x.deliveryCode, x.roadName, x.roadNo, x.sect, x.hasSection ? '있음' : '없음', x.layerCount, x.newTotal, x.deleteTotal,
            x.issues.nn, x.issues.code, x.issues.dup, x.issues.geom, x.issues.encoding, x.issues.mismatch, x.issues.position]),
        [18, 14, 10, 8, 14, 10, 8, 8, 12, 10, 8, 10, 8, 14, 10]);
    // 3) 결함 목록(전체)
    sheet('결함 목록', ['검사항목', '레이어코드', '레이어', '대상ID', '파일', '행', '필드', '필드명', '내용'],
        (result._allDefects || []).map((r) => [r.check, r.code, r.layer, r.pk, r.file, r.row, r.field, r.label, r.detail]), [12, 12, 18, 30, 34, 8, 14, 16, 50]);
    // 4) 납품 데이터 점검(ID 중복·도형·인코딩·관리번호·연장)
    const ig = result.integrity;
    const igRows = [];
    (ig.idDuplicates || []).forEach((x) => igRows.push(['ID 중복', x.koreanName, `${x.pk} — ${x.count}번 나옴 ${(x.locations || []).map((l) => (typeof l === 'string' ? l : flat(l))).join(' / ')}`]));
    (ig.deleteConflicts || []).forEach((x) => igRows.push(['신규·삭제 ID 겹침', x.koreanName, x.pk]));
    (ig.geometry || []).forEach((x) => igRows.push(['도형 종류', x.koreanName || x.code || '', flat(x)]));
    (ig.encoding || []).forEach((x) => igRows.push(['한글 인코딩', '', typeof x === 'string' ? x : flat(x)]));
    (ig.routeMismatch || []).forEach((x) => igRows.push(['관리번호 불일치', '', typeof x === 'string' ? x : flat(x)]));
    const lc = ig.lengthCheck || {};
    for (const [k, label] of [['swaps', '구간 선이 서로 바뀐 의심'], ['mismatches', '구간 연장 불일치'], ['facilityOver', '시설물 위치가 연장 초과'], ['offRoute', '시설물이 구간 선에서 멀리 떨어짐']]) {
        (lc[k] || []).forEach((x) => igRows.push([label, '', typeof x === 'string' ? x : (x.message || flat(x.a ? { ...x.a, ...Object.fromEntries(Object.entries(x.b || {}).map(([a, b]) => ['b_' + a, b])) } : x))]));
    }
    sheet('납품 데이터 점검', ['점검', '레이어', '내용'], igRows, [22, 22, 110]);
    // 5) 구간·도면 위치 점검
    const g = result.geometry || {};
    const gRows = [];
    (g.sectionLine || []).forEach((x) => gRows.push(['구간 선', x.section || '', x.message]));
    (g.sectorPosition || []).forEach((x) => gRows.push(['500m 선 위치', x.section || '', x.message]));
    (g.completeness || []).forEach((x) => gRows.push(['완전성', x.section || '', x.message]));
    const fitD = g.drawingFit || {};
    (fitD.bad || []).forEach((x) => gRows.push([x.kind === 'scale' ? '도면 크기' : '도면 위치', x.section || '', `${x.name} — ${flat(x)}`]));
    (fitD.elsewhere || []).forEach((x) => gRows.push(['도면이 다른 구간 위치', x.section || '', `${x.name} — ${flat(x)}`]));
    (fitD.short || []).forEach((x) => gRows.push(['도면 길이 짧음', x.section || '', `${x.name} — 500m 선보다 ${x.shortM}m 짧게 그려짐(양 끝이 잘림)`]));
    sheet('구간·도면 위치', ['점검', '구간', '내용'], gRows, [18, 26, 110]);
    // 6) 사진·보고서 누락(전체)
    sheet('사진·보고서 누락', ['레이어코드', '레이어', '시설물 ID'], (result._missingAll || []).map((x) => [x.code, x.layer, x.id]), [12, 22, 50]);
    // 7) 연결 안 된 사진·보고서, 파일 손상
    const fRows = [];
    ((result.attachments && result.attachments.unmatched) || []).forEach((x) => fRows.push(['시설물에 연결되지 않은 파일', typeof x === 'string' ? x : (x.name || x.file || flat(x))]));
    ((result.fileCheck && result.fileCheck.broken) || []).forEach((x) => fRows.push(['손상된 파일', typeof x === 'string' ? x : (x.file || x.name ? `${x.file || x.name} — ${x.reason || x.problem || ''}` : flat(x))]));
    sheet('파일 점검', ['점검', '내용'], fRows, [28, 110]);
    return Buffer.from(await wb.xlsx.writeBuffer());
}

// 검사 기준 스키마(시설물 레이어 49종의 필드 구성) — "검사 기준 스키마" 보기 화면과 CSV 내려받기에 쓴다.
function buildSchemaDoc() {
    const { GOV_LAYER_MAP } = require('../server/lib/govLayerMap');
    const { GOV_LAYER_GEOM, GEOM_KIND_LABEL } = require('../server/lib/govLayerGeom');
    const { getTableLabels } = require('../server/lib/schemaLabels');
    const HIDDEN = new Set(['geom', 'sigungu_code']);
    const layers = Object.entries(GOV_LAYER_MAP).map(([code, v]) => {
        const t = snapshot.tables[v.table] || { columns: [], required: [] };
        const labels = getTableLabels(v.table);
        const req = new Set(t.required);
        return {
            code, name: v.koreanName, table: v.table,
            geom: GEOM_KIND_LABEL[GOV_LAYER_GEOM[code]] || '',
            columns: t.columns.filter((c) => !HIDDEN.has(c)).map((c) => ({ name: c, label: labels[c] || '', required: req.has(c) })),
        };
    });
    return { generatedAt: snapshot.generatedAt, layers };
}
function schemaToCsv(doc) {
    const q = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
    const rows = [['레이어코드', '레이어명', '테이블', '도형', '필드', '한글 설명', '필수'].map(q).join(',')];
    for (const l of doc.layers) for (const c of l.columns) rows.push([l.code, l.name, l.table, l.geom, c.name, c.label, c.required ? '필수' : ''].map(q).join(','));
    return '\ufeff' + rows.join('\r\n') + '\r\n';
}

module.exports = { inspect, defectsToCsv, buildLedger, buildSchemaDoc, schemaToCsv, buildResultWorkbook };
