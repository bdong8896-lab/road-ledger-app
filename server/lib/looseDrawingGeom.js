// 붙일 구간이 여럿이라 사용자가 골라야 하는 구간 도면 묶음(looseDrawingPlan.groups)을, 도면의 실제 위치로 미리 골라 준다.
// 도면 파일명에는 노선번호 + 구간 2자리뿐이라 001/101을 구분하지 못하지만, 도면 안의 도로 중심선을 후보 구간의 같은 500m 구간 선
// (road_sectors)에 겹쳐 보면 맞는 구간에서만 몇 m 이내로 딱 맞는다(lib/sheetFit.js). 후보 중 맞는 구간이 하나뿐일 때만 고른다.
const { readSheetCenterline, fitCenterlineToLonLat } = require('./sheetFit');
const { parseStationFilename } = require('./routeFileNaming');

const normRoute = (v) => { const n = Number(v); return Number.isFinite(n) ? String(n) : String(v); };
const lineKey = (routeNo, sect, startKm) => `${normRoute(routeNo)}|${String(sect).padStart(3, '0')}|${Math.round(Number(startKm) * 1000)}`;

// geom(GeoJSON LineString/MultiLineString) → [lon,lat] 점 배열
function lonLatOf(geom) {
    if (!geom) return null;
    if (geom.type === 'LineString') return geom.coordinates;
    if (geom.type === 'MultiLineString') return geom.coordinates.flat();
    return null;
}

// 구간 선 조회표를 만든다. dbRows: [{ road_no, sect, sect_st, geom }], packageRecords: parseSectorShpFiles가 연결까지 마친 [{ roadNo, sect, sectSt, geom }]
function buildSectorLineLookup(dbRows, packageRecords) {
    const map = new Map();
    for (const r of dbRows || []) { const l = lonLatOf(typeof r.geom === 'string' ? JSON.parse(r.geom) : r.geom); if (l) map.set(lineKey(r.road_no, r.sect, r.sect_st), l); }
    // 이번 납품의 500m 구간이 서버 것보다 우선한다(곧 그것으로 바뀐다)
    for (const r of packageRecords || []) { const l = lonLatOf(r.geom); if (l) map.set(lineKey(r.roadNo, r.sect, r.sectSt), l); }
    return (routeNo, sect, startKm) => map.get(lineKey(routeNo, sect, startKm)) || null;
}

// groups: buildDrawingPlan().groups (각 묶음에 열거되지 않는 samples: [{ path, name }]가 달려 있다). suggested가 비어 있는 묶음만 본다.
// 반환: 고른 묶음 수. 묶음에 suggested/suggestedBy를 채운다.
function suggestGroupsByGeometry(groups, lineOf, { maxSamples = 4 } = {}) {
    let picked = 0;
    const clCache = new Map();
    const centerline = (p) => {
        if (!clCache.has(p)) { try { clCache.set(p, readSheetCenterline(p)); } catch (e) { clCache.set(p, null); } }
        return clCache.get(p);
    };
    for (const g of groups) {
        if (g.suggested || g.candidates.length < 1 || !g.samples || !g.samples.length) continue; // 후보가 하나뿐이어도 읍면 이름이 어긋난 묶음이면 위치로 확인한다
        // 500m 단위(P/Y/U) 도면만 시작 km를 알 수 있다. 평면도(P)를 먼저, 구간 앞뒤에 고르게 흩어 몇 개만 본다.
        const withKm = g.samples.map((s) => ({ ...s, st: parseStationFilename(s.name, null) })).filter((s) => s.st);
        withKm.sort((a, b) => (a.st.segVariant === 'P' ? 0 : 1) - (b.st.segVariant === 'P' ? 0 : 1) || a.st.segStartKm - b.st.segStartKm);
        const pool = withKm.filter((s) => s.st.segVariant === withKm[0].st.segVariant);
        const chosen = pool.length <= maxSamples ? pool : Array.from({ length: maxSamples }, (_, i) => pool[Math.floor((i * (pool.length - 1)) / (maxSamples - 1))]);
        const detail = [];
        // 후보마다 고른 도면들을 그 후보의 구간 선에 맞춘 오차(m)의 중앙값을 구한다. 같은 노선의 다른 구간도 근처에 있어
        // "오차 25m 이내"로는 서로 구분되지 않는다(틀린 구간도 3~15m로 맞는 일이 있다) — 맞는 구간은 대개 3m 안이고 틀린 구간보다
        // 눈에 띄게 작다. 그래서 가장 잘 맞는 후보가 충분히 작고(<= 6m) 다음 후보보다 확실히 작을 때만(절반 이하) 고른다.
        const scored = [];
        for (const c of g.candidates) {
            const rmsList = [];
            for (const s of chosen) {
                const line = lineOf(g.routeNo, c.sect, s.st.segStartKm);
                if (!line) continue; // 이 후보에는 그 위치의 500m 구간이 없다 — 근거가 없는 것으로 본다
                const fit = fitCenterlineToLonLat(centerline(s.path), line);
                rmsList.push(fit && Math.abs(fit.scale - 1) < 0.1 ? fit.rms : 99);
            }
            rmsList.sort((x, y) => x - y);
            const median = rmsList.length ? rmsList[Math.floor((rmsList.length - 1) / 2)] : null;
            scored.push({ sect: c.sect, tested: rmsList.length, rms: median });
        }
        const withEvidence = scored.filter((x) => x.rms != null).sort((x, y) => x.rms - y.rms);
        detail.push(...scored);
        if (withEvidence.length && withEvidence[0].rms <= 6 && (withEvidence.length === 1 || withEvidence[1].rms >= Math.max(withEvidence[0].rms * 2, withEvidence[0].rms + 2))) {
            // 후보가 하나만 근거가 있을 때(다른 후보엔 그 위치의 500m 구간이 없음)는 그것을 고른다
            g.suggested = withEvidence[0].sect; g.suggestedBy = 'geometry'; picked++;
        }
        g.geometryChecked = detail; // 디버깅·표시용
    }
    return picked;
}

// 서버 DB의 500m 선(road_sectors)과 이번 납품 안의 500m SHP로 조회표를 만든다(미리보기·등록 단계가 같이 쓴다).
async function sectorLineLookupFor(parsed, extractDir, groups) {
    const pool = require('../db');
    const { parseSectorShpFiles, makeSectorResolver } = require('./bulkImportSectors');
    const routeNos = [...new Set(groups.map((g) => String(g.routeNo)))];
    const routeNoVariants = [...new Set(routeNos.flatMap((r) => [r, String(Number(r)), String(Number(r)).padStart(4, '0')]))];
    const { rows } = await pool.query('SELECT road_no, sect, sect_st, geom FROM road_sectors WHERE road_no = ANY($1::text[])', [routeNoVariants]);
    let pkgRecords = [];
    try {
        const roots = new Map();
        for (const sr of (parsed && parsed.sectionRecords) || []) {
            if (!sr.deliveryRoot) continue;
            if (!roots.has(sr.deliveryRoot)) roots.set(sr.deliveryRoot, []);
            roots.get(sr.deliveryRoot).push(sr);
        }
        const resolve = makeSectorResolver([...roots].map(([root, sections]) => ({ root, sections })), extractDir);
        pkgRecords = parseSectorShpFiles(extractDir).records.map((rec) => { const t = resolve(rec); return { ...rec, roadNo: t.roadNo, sect: t.sect }; });
    } catch (e) { /* 이번 납품에 500m 구간 SHP가 없어도 서버 것으로 계속한다 */ }
    return buildSectorLineLookup(rows, pkgRecords);
}

module.exports = { buildSectorLineLookup, suggestGroupsByGeometry, lonLatOf, sectorLineLookupFor };
