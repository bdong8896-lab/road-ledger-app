// 일괄등록 납품 폴더 안의 500m 단위 구간 SHP를 찾아 road_sectors 테이블용 레코드로
// 파싱한다. 국토부 표준 49개 레이어(GOV_LAYER_MAP)와 달리 이 시스템만의 항목이라
// 파일명 규칙이 없고, DBF 자체에 ROAD_NO/SECT가 있어 노선을 미리 고를 필요도 없다.
// 두 가지 배치를 모두 찾는다:
//   1) "500SHP" 폴더 안의 .shp 전부(예전 배치, zip/폴더 어디에 있든)
//   2) 납품 폴더(관리번호 폴더) 바로 아래 같은 곳에 놓인 "{도로종류}{노선번호}.shp"
//      (예: 589502026008001/군도0008.shp, 415902026101001/면도0101.shp) — LAYER 밖에 있고
//      DBF에 ROAD_NO/SECT/SECT_ST/SECT_ED 필드가 있는 .shp는 이름과 상관없이 500m 구간으로 본다.
// SHP/DBF/CRS 파싱은 bulkImportParse.js가 국토부 레이어에 쓰는 것과 완전히
// 같은 함수를 그대로 재사용한다(좌표계 변환 코드 포함, 새로 짤 것 없음).
const fs = require('fs');
const path = require('path');
const { parseDbf } = require('./dbfParser');
const { parseShp } = require('./shpParser');
const { detectCrs, reprojectGeometry, checkCoordinatePosition, shpHeaderBbox } = require('./crsRegistry');

// extractDir 이하 어디에 있든 이름이 500SHP(대소문자 무관)인 폴더를 전부 찾는다.
function findSectorShpDirs(extractDir) {
    const out = [];
    const walk = (dir) => {
        for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
            if (!name.isDirectory()) continue;
            const full = path.join(dir, name.name);
            if (/^500SHP$/i.test(name.name)) out.push(full);
            else walk(full);
        }
    };
    if (fs.existsSync(extractDir)) walk(extractDir);
    return out;
}

const SECTOR_DBF_FIELDS = ['ROAD_NO', 'SECT', 'SECT_ST', 'SECT_ED'];

// 500m 구간 SHP로 볼 .shp 목록: { dir, shpFile } — 위 두 배치를 합친다.
function findSectorShpFiles(extractDir) {
    const found = new Map(); // 전체 경로 -> { dir, shpFile }
    const add = (dir, shpFile) => found.set(path.join(dir, shpFile).toLowerCase(), { dir, shpFile });

    for (const dir of findSectorShpDirs(extractDir)) {
        for (const f of fs.readdirSync(dir)) if (/\.shp$/i.test(f)) add(dir, f);
    }

    // 2) LAYER 폴더(국토부 레이어)는 건너뛰고, 그 밖의 .shp 중 DBF 필드가 500m 구간 형식인 것만.
    const walk = (dir) => {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
        const names = entries.filter((e) => e.isFile()).map((e) => e.name);
        for (const shpFile of names.filter((n) => /\.shp$/i.test(n))) {
            if (found.has(path.join(dir, shpFile).toLowerCase())) continue;
            const base = shpFile.slice(0, -4).toLowerCase();
            const dbfFile = names.find((n) => n.toLowerCase() === `${base}.dbf`);
            if (!dbfFile) continue;
            try {
                const fields = parseDbf(fs.readFileSync(path.join(dir, dbfFile))).fields.map((f) => f.name.toUpperCase());
                if (SECTOR_DBF_FIELDS.every((f) => fields.includes(f))) add(dir, shpFile);
            } catch (e) { /* 읽을 수 없는 DBF는 500m 구간 파일이 아니라고 본다 */ }
        }
        for (const e of entries) {
            if (e.isDirectory() && !/^LAYER$/i.test(e.name)) walk(path.join(dir, e.name));
        }
    };
    if (fs.existsSync(extractDir)) walk(extractDir);

    // 디렉터리별로 묶어 돌려준다(기존 파싱 루프가 폴더 단위로 .prj/.dbf를 찾는다).
    const byDir = new Map();
    for (const { dir, shpFile } of found.values()) {
        if (!byDir.has(dir)) byDir.set(dir, []);
        byDir.get(dir).push(shpFile);
    }
    return byDir;
}

// DBF 필드명은 대소문자를 구분하지 않고 찾는다(국토부 납품과 달리 이 SHP는
// 벤더가 자유롭게 만들 여지가 있어, 표기 차이에 방어적으로 대응).
function fieldValue(rec, name) {
    const key = Object.keys(rec).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? rec[key] : undefined;
}

// extractDir 밑의 모든 500SHP 폴더에서 .shp+.dbf(+.prj) 쌍을 찾아 파싱한다.
// 개별 파일/레코드 실패는 전체를 막지 않고 warnings에 쌓기만 한다(다른
// 500SHP 파일이나 국토부 레이어 파싱에는 영향 없음).
// 납품 폴더(관리번호 15~16자리) 이름의 앞 5자리 = 관리기관(시군구) 코드. 위치 검사의 기준 지역을 찾는 데 쓴다.
function guessAgencyCode(extractDir) {
    const walk = (dir, depth) => {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return null; }
        for (const e of entries) {
            if (e.isDirectory() && /^\d{15,16}$/.test(e.name)) return e.name.slice(0, 5);
        }
        if (depth >= 3) return null;
        for (const e of entries) {
            if (e.isDirectory()) { const r = walk(path.join(dir, e.name), depth + 1); if (r) return r; }
        }
        return null;
    };
    return walk(extractDir, 0);
}

function parseSectorShpFiles(extractDir) {
    const records = [];
    const warnings = [];
    const positionIssues = [];
    let agency;

    for (const [dir, shpFiles] of findSectorShpFiles(extractDir)) {
        const files = fs.readdirSync(dir);

        for (const shpFile of shpFiles) {
            const base = shpFile.slice(0, -4).toLowerCase();
            const dbfFile = files.find((f) => f.toLowerCase() === `${base}.dbf`);
            if (!dbfFile) {
                warnings.push(`${shpFile}: 같은 이름의 .dbf가 없어 건너뜁니다.`);
                continue;
            }
            const prjFile = files.find((f) => f.toLowerCase() === `${base}.prj`);

            let geoms;
            try {
                geoms = parseShp(fs.readFileSync(path.join(dir, shpFile)));
            } catch (e) {
                warnings.push(`${shpFile}: SHP 파싱 실패 — ${e.message}`);
                continue;
            }

            let parsedDbf;
            try {
                parsedDbf = parseDbf(fs.readFileSync(path.join(dir, dbfFile)));
            } catch (e) {
                warnings.push(`${dbfFile}: DBF 파싱 실패 — ${e.message}`);
                continue;
            }

            let crs = { matched: false, epsg: null };
            if (prjFile) {
                crs = detectCrs(fs.readFileSync(path.join(dir, prjFile), 'utf8'));
            }
            if (!crs.matched) {
                warnings.push(`${shpFile}: 좌표계를 인식할 수 없어 건너뜁니다(.prj 확인 필요).`);
                continue;
            }
            // 좌표값 위치 검사 — .prj 선언과 실제 좌표값이 다르면(좌표계 정의만 바꾸고 변환 안 한 파일 등) 추정한 좌표계로 읽는다.
            let readEpsg = crs.epsg;
            let shpBuf = null;
            try { shpBuf = fs.readFileSync(path.join(dir, shpFile)); } catch (e) { /* 위에서 이미 읽었음 */ }
            if (agency === undefined) agency = guessAgencyCode(extractDir);
            const pos = checkCoordinatePosition(shpHeaderBbox(shpBuf), crs.epsg, agency);
            if (!pos.ok) {
                positionIssues.push({ file: shpFile, declaredEpsg: crs.epsg, actualEpsg: pos.actualEpsg, actualLabel: pos.actualLabel });
                if (pos.actualEpsg) {
                    readEpsg = pos.actualEpsg;
                    warnings.push(`${shpFile}: .prj는 ${crs.epsg}인데 좌표값은 ${pos.actualEpsg}(${pos.actualLabel}) 값으로 보입니다 — 그 좌표계로 읽어 저장합니다. 원본 파일은 고쳐서 다시 제출해야 합니다.`);
                } else {
                    warnings.push(`${shpFile}: 좌표값이 ${crs.epsg}로 읽으면 ${pos.scope === 'sigungu' ? '해당 시군구' : '남한'} 밖이고 다른 좌표계로도 맞지 않아 건너뜁니다.`);
                    continue;
                }
            }

            parsedDbf.records.forEach((rec, i) => {
                const roadNo = fieldValue(rec, 'ROAD_NO');
                const sect = fieldValue(rec, 'SECT');
                if (!roadNo || sect === undefined || sect === null || sect === '') {
                    warnings.push(`${dbfFile} ${i + 1}번 레코드: ROAD_NO/SECT 값이 비어 있거나 필드가 없어 건너뜁니다(구간 번호 SECT가 있어야 구간에 연결됩니다).`);
                    return;
                }
                const geom = geoms[i] ? reprojectGeometry(geoms[i], readEpsg) : null;
                if (!geom) {
                    warnings.push(`${dbfFile} ${i + 1}번 레코드: 지오메트리가 없어 건너뜁니다.`);
                    return;
                }
                records.push({
                    roadNo: String(roadNo).trim(),
                    sect: String(sect).trim().padStart(3, '0'),
                    sectRaw: String(sect).trim(), // 원본 값(2자리일 수 있음) — 구간번호 앞 자리를 바꾼 도로(001/101)를 가려내는 데 쓴다
                    shpName: shpFile,
                    shpDir: dir, // 이 SHP가 놓인 폴더 — 같은 폴더(또는 그 바로 아래)의 납품 폴더와 연결하는 데 쓴다
                    sectSt: Number(fieldValue(rec, 'SECT_ST')) || 0,
                    sectEd: Number(fieldValue(rec, 'SECT_ED')) || 0,
                    sectLen: Number(fieldValue(rec, 'SECT_LEN')) || 0,
                    geom,
                });
            });
        }
    }

    return { records, warnings, positionIssues };
}

// 500m 구간 조각이 붙을 (노선번호, 구간)을 정하는 함수를 만든다. roots: [{ root, sections: [{ row }] }] — 이번 납품의 납품 폴더와 그 구간들.
// SHP의 ROAD_NO가 납품 폴더 이름(예: 양감0102)과 같으면 그 폴더의 구간으로 연결한다. 같은 노선번호의 도로가 읍면마다 있어
// 구간번호 앞 자리(001/101)로 구분한 납품이 이 경우다(SECT는 2자리여도 끝 두 자리가 같은 구간을 찾는다). 아니면 값을 그대로 쓴다.
function makeSectorResolver(roots, extractDir) {
    const alias = new Map(); // 납품 폴더 이름 -> [{ roadNo, sect }]
    const byDir = new Map(); // 폴더 경로 -> [{ roadNo, sect }] — 그 폴더 바로 아래의 납품 폴더들의 구간
    const addDir = (dir, list) => {
        const k = path.resolve(dir);
        if (!byDir.has(k)) byDir.set(k, []);
        byDir.get(k).push(...list);
    };
    for (const { root, sections } of roots) {
        const list = sections.map((sr) => ({ roadNo: sr.row.road_no, sect: String(sr.row.sect).padStart(3, '0') }));
        const parent = path.dirname(root);
        // 폴더 경로로 잇는 방식은 폴더 이름과 상관없이 동작한다. 읍면 폴더를 통째로 올리든(양감0102_NO1), 그 폴더 안을 바로 올려
        // 폴더 이름이 사라지든(납품 폴더가 압축 해제 폴더 바로 아래) 500m SHP는 같은 폴더 안에 있기 때문이다.
        addDir(parent, list);
        addDir(root, list);
        if (path.resolve(parent) === path.resolve(extractDir)) continue;
        const name = path.basename(parent);
        if (!alias.has(name)) alias.set(name, []);
        alias.get(name).push(...list);
    }
    const pick = (list, rec) => {
        const raw = String(rec.sectRaw || rec.sect);
        return list.find((s) => s.sect === raw.padStart(3, '0')) || list.find((s) => Number(s.sect) % 100 === Number(raw) % 100) || null;
    };
    return (rec) => {
        // 1) SHP가 놓인 폴더의 납품 구간 — 노선번호가 같은 것만(ROAD_NO가 '양감0102' 같은 폴더 이름이면 노선번호는 보지 않는다)
        if (rec.shpDir) {
            const list = byDir.get(path.resolve(rec.shpDir));
            if (list && list.length) {
                const sameNo = list.filter((s) => String(s.roadNo) === String(rec.roadNo));
                // ROAD_NO가 숫자 노선번호(0008)인데 이 폴더에 같은 번호가 없으면 다른 도로일 수 있어 폴더 연결을 쓰지 않는다.
                const folderLike = !/^\d+$/.test(String(rec.roadNo));
                const hit = pick(sameNo.length ? sameNo : (folderLike ? list : []), rec);
                if (hit) return { roadNo: hit.roadNo, sect: hit.sect };
            }
        }
        // 2) 납품 폴더 이름(예: 양감0102)과 SHP의 ROAD_NO가 같은 경우
        const list = alias.get(rec.roadNo);
        if (!list) return { roadNo: rec.roadNo, sect: rec.sect };
        const hit = pick(list, rec);
        return hit ? { roadNo: hit.roadNo, sect: hit.sect } : { roadNo: rec.roadNo, sect: rec.sect };
    };
}

module.exports = { findSectorShpDirs, findSectorShpFiles, parseSectorShpFiles, makeSectorResolver };
