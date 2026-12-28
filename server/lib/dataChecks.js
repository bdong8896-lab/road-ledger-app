// 데이터 점검 — 등록된 데이터에서 눈으로 찾기 어려운 문제를 목록으로 뽑는다(읽기 전용, 아무것도 고치지 않는다).
//   1) 중복 노선: 같은 노선인데 이름만 다르게 등록된 경우, 이름은 같은데 노선번호가 다른 경우, 같은 구간이 두 번 등록된 경우
//   2) 노선에서 벗어난 시설물: 시설물 위치가 자기 구간의 선(road_sections.geom)에서 기준 거리(기본 200m) 넘게 떨어진 것
//   3) 시설물 ID 문제: 같은 ID가 여러 테이블에 있는 경우, ID에 들어 있는 노선 정보(도로종류/노선번호/구간)가 행의 값과 다른 경우
const pool = require('../db');
const { GOV_LAYER_MAP } = require('./govLayerMap');
const { lineParts, buildRoute, distToRoute, samplePoints, geomLengthM, OFF_ROUTE_SKIP } = require('./routeGeom');

const LAYERS = Object.values(GOV_LAYER_MAP).filter((l) => l.pkColumn === 'rdid');
const KIND = new Map(LAYERS.map((l) => [l.table, l.koreanName.replace(/^\d+\./, '')]));
const MAX_ITEMS = 300;
const yieldLoop = () => new Promise((r) => setImmediate(r));

function normName(name) {
    return String(name || '').toLowerCase().replace(/[\s\-_·.,()[\]]/g, '');
}

function scope(user, params, col = 'sigungu_code') {
    if (!user.sigunguCode) return '';
    params.push(user.sigunguCode);
    return ` AND (${col} = $${params.length} OR ${col} IS NULL)`;
}

// ---------- 1) 중복 노선 ----------
async function checkDuplicateRoutes(user) {
    const params = [];
    const { rows } = await pool.query(
        `SELECT rdid, sigungu_code, road_rank_code, road_rank_name, route_no, route_name, sect, length_m
         FROM road_sections WHERE true${scope(user, params)} ORDER BY road_rank_code, route_no, sect`, params
    );
    const brief = (r) => ({ rdid: r.rdid, rank: r.road_rank_name, routeNo: r.route_no, routeName: r.route_name, sect: r.sect, lengthM: r.length_m == null ? null : Number(r.length_m) });
    const groups = [];

    const byNo = new Map();
    const byName = new Map();
    const bySect = new Map();
    for (const r of rows) {
        const sg = r.sigungu_code || '';
        const kNo = `${sg}|${r.road_rank_code}|${r.route_no || ''}`;
        if (!byNo.has(kNo)) byNo.set(kNo, []);
        byNo.get(kNo).push(r);
        const kName = `${sg}|${r.road_rank_code}|${normName(r.route_name)}`;
        if (normName(r.route_name)) { if (!byName.has(kName)) byName.set(kName, []); byName.get(kName).push(r); }
        const kSect = `${sg}|${r.road_rank_code}|${r.route_no || ''}|${r.sect || ''}`;
        if (!bySect.has(kSect)) bySect.set(kSect, []);
        bySect.get(kSect).push(r);
    }
    for (const list of byNo.values()) {
        const names = new Set(list.map((r) => String(r.route_name || '').trim()));
        if (names.size > 1) groups.push({ reason: '같은 노선번호인데 노선명이 다릅니다', sections: list.map(brief), sigungu: list[0].sigungu_code });
    }
    for (const list of byName.values()) {
        const nos = new Set(list.map((r) => r.route_no || ''));
        if (nos.size > 1) groups.push({ reason: '노선명은 같은데 노선번호가 다릅니다', sections: list.map(brief), sigungu: list[0].sigungu_code });
    }
    for (const list of bySect.values()) {
        if (list.length > 1) groups.push({ reason: '같은 구간이 두 번 이상 등록돼 있습니다', sections: list.map(brief), sigungu: list[0].sigungu_code });
    }
    return { total: groups.length, items: groups.slice(0, MAX_ITEMS) };
}

// ---------- 2) 노선에서 벗어난 시설물 ----------
async function checkOffRoute(user, thresholdM, onProgress) {
    const params = [];
    const { rows: sections } = await pool.query(
        `SELECT rdid, sigungu_code, road_rank_code, route_no, route_name, road_rank_name, sect, geom
         FROM road_sections WHERE true${scope(user, params)}`, params
    );
    const routes = new Map(); // "sg|rank|no|sect" -> {route, label}
    const noGeom = [];
    for (const s of sections) {
        const route = buildRoute(s.geom);
        const label = `${s.road_rank_name || ''} ${s.route_no ? s.route_no + ' ' : ''}${s.route_name || ''} ${s.sect || ''}구간`.replace(/\s+/g, ' ').trim();
        if (!route) { noGeom.push({ rdid: s.rdid, label }); continue; }
        routes.set(`${s.sigungu_code || ''}|${s.road_rank_code}|${s.route_no}|${s.sect}`, { route, label, rdid: s.rdid });
    }
    const tables = LAYERS.filter((l) => !OFF_ROUTE_SKIP.has(l.table));
    const items = [];
    let total = 0; let checked = 0; let unmatched = 0;

    for (let ti = 0; ti < tables.length; ti++) {
        const { table } = tables[ti];
        if (onProgress) onProgress(`위치 점검: ${KIND.get(table)}`, ti, tables.length);
        let last = '';
        for (;;) {
            const p = [last];
            const sc = scope(user, p);
            let rows;
            try {
                ({ rows } = await pool.query(
                    `SELECT rdid, geom, sigungu_code, road_rank, road_no, sect FROM ${table}
                     WHERE rdid > $1 AND geom IS NOT NULL${sc} ORDER BY rdid LIMIT 3000`, p
                ));
            } catch (e) { rows = []; }
            if (!rows.length) break;
            last = rows[rows.length - 1].rdid;
            for (const r of rows) {
                const hit = routes.get(`${r.sigungu_code || ''}|${r.road_rank}|${r.road_no}|${r.sect}`);
                if (!hit) { unmatched++; continue; }
                const pts = samplePoints(r.geom);
                if (!pts.length) continue;
                checked++;
                const { route } = hit;
                // 구간 선의 범위(bbox)에서 기준 거리 넘게 떨어져 있으면 선과의 거리를 계산하지 않아도 벗어난 것
                let minD = Infinity;
                for (const c of pts) {
                    const x = c[0] * route.kx; const y = c[1] * route.ky;
                    const [bx0, by0, bx1, by1] = route.bbox;
                    const dxb = Math.max(bx0 - x, 0, x - bx1); const dyb = Math.max(by0 - y, 0, y - by1);
                    const dBox = Math.hypot(dxb, dyb);
                    const d = dBox > thresholdM ? dBox : distToRoute(route, c[0], c[1], thresholdM);
                    if (d < minD) minD = d;
                    if (minD <= thresholdM) break;
                }
                if (minD > thresholdM) {
                    minD = Math.min(...pts.map((c) => distToRoute(route, c[0], c[1]))); // 실제 거리(상자 바깥은 근사값이었으므로)
                    total++;
                    items.push({ table, kind: KIND.get(table), rdid: r.rdid, routeLabel: hit.label, sectionRdid: hit.rdid, distanceM: Math.round(minD) });
                }
            }
            await yieldLoop();
        }
    }
    items.sort((a, b) => b.distanceM - a.distanceM);
    return { total, checked, unmatched, thresholdM, noGeomSections: noGeom.length, noGeom: noGeom.slice(0, 50), items: items.slice(0, MAX_ITEMS) };
}

// ---------- 3) 시설물 ID ----------
async function checkIds(user) {
    // (a) 같은 ID가 둘 이상의 테이블에 있는 경우
    const parts = LAYERS.map((l) => {
        const sc = user.sigunguCode ? ` WHERE (sigungu_code = $1 OR sigungu_code IS NULL)` : '';
        return `SELECT rdid, '${l.table}' AS t FROM ${l.table}${sc}`;
    });
    const p = user.sigunguCode ? [user.sigunguCode] : [];
    const dup = await pool.query(
        `SELECT rdid, array_agg(t ORDER BY t) AS tables FROM (${parts.join(' UNION ALL ')}) u GROUP BY rdid HAVING COUNT(*) > 1 ORDER BY rdid LIMIT ${MAX_ITEMS + 1}`, p
    );
    const crossTable = dup.rows.slice(0, MAX_ITEMS).map((r) => ({ rdid: r.rdid, kinds: r.tables.map((t) => KIND.get(t) || t) }));

    // (b) ID 안의 도로종류(4~7번째)/노선번호(13~16)/구간(17~19)이 행의 값과 다른 경우
    const mismatch = [];
    let mismatchTotal = 0;
    for (const l of LAYERS) {
        const params = [];
        const sc = scope(user, params);
        try {
            const { rows } = await pool.query(
                `SELECT rdid, road_rank, road_no, sect, COUNT(*) OVER () AS n FROM ${l.table}
                 WHERE (substr(rdid, 4, 4) <> road_rank OR substr(rdid, 13, 4) <> road_no OR substr(rdid, 17, 3) <> sect)${sc}
                 ORDER BY rdid LIMIT 50`, params
            );
            if (rows.length) mismatchTotal += Number(rows[0].n);
            for (const r of rows) {
                if (mismatch.length < MAX_ITEMS) mismatch.push({ table: l.table, kind: KIND.get(l.table), rdid: r.rdid, rowKey: `${r.road_rank}/${r.road_no}/${r.sect}`, idKey: `${r.rdid.substr(3, 4)}/${r.rdid.substr(12, 4)}/${r.rdid.substr(16, 3)}` });
            }
        } catch (e) { /* 컬럼이 다른 테이블은 건너뜀 */ }
    }
    // 구간(road_sections) 자신의 ID도 같은 방식으로 본다
    const sp = [];
    const { rows: secRows } = await pool.query(
        `SELECT rdid, road_rank_code, route_no, sect FROM road_sections
         WHERE (substr(rdid, 4, 4) <> road_rank_code OR substr(rdid, 13, 4) <> route_no OR substr(rdid, 17, 3) <> sect)${scope(user, sp)} ORDER BY rdid LIMIT 50`, sp
    );
    for (const r of secRows) {
        mismatchTotal++;
        if (mismatch.length < MAX_ITEMS) mismatch.push({ table: 'road_sections', kind: '구간(대장)', rdid: r.rdid, rowKey: `${r.road_rank_code}/${r.route_no}/${r.sect}`, idKey: `${r.rdid.substr(3, 4)}/${r.rdid.substr(12, 4)}/${r.rdid.substr(16, 3)}` });
    }
    return { crossTable: { total: dup.rows.length, items: crossTable, capped: dup.rows.length > MAX_ITEMS }, mismatch: { total: mismatchTotal, items: mismatch } };
}

// ---------- 4) 구간 연장·500m 구간 일관성 ----------
// 값 하나하나는 정상으로 보여 위의 점검에 안 걸리지만 서로 어긋나는 경우를 찾는다.
//   · 지도 선의 길이 ≠ 연장 속성 (선 또는 연장이 틀렸거나, 같은 노선 두 구간의 선이 서로 바뀐 경우)
//   · 시설물 위치(시점에서 km)가 구간 연장을 넘는 경우
//   · 500m 구간선의 끝(km)이 연장과 다른 경우
const LEN_TOLERANCE = 0.05;
const LEN_MIN_DIFF_M = 10;
const lenOff = (geo, attr) => Math.abs(geo - attr) > LEN_MIN_DIFF_M && Math.abs(geo - attr) / attr > LEN_TOLERANCE;
const lenNear = (a, b) => b > 0 && (Math.abs(a - b) <= LEN_MIN_DIFF_M || Math.abs(a - b) / b <= LEN_TOLERANCE);

async function checkSectionConsistency(user) {
    const params = [];
    const { rows } = await pool.query(
        `SELECT rdid, sigungu_code, road_rank_code, route_no, route_name, sect, length_m, geom
         FROM road_sections WHERE true${scope(user, params)} ORDER BY road_rank_code, route_no, sect`, params
    );
    const secs = rows.map((r) => ({
        rdid: r.rdid, sg: r.sigungu_code || '', rank: r.road_rank_code, routeNo: r.route_no || '', routeName: r.route_name || '', sect: r.sect || '',
        attr: r.length_m == null ? null : Number(r.length_m), geo: geomLengthM(r.geom),
    }));
    const label = (x) => `${x.routeName || ''} ${x.routeNo}-${x.sect}`.trim();
    const withBoth = secs.filter((x) => x.attr > 0 && x.geo !== null);
    withBoth.forEach((x) => { x.bad = lenOff(x.geo, x.attr); });

    const swaps = []; const swapped = new Set();
    for (let i = 0; i < withBoth.length; i++) {
        for (let j = i + 1; j < withBoth.length; j++) {
            const A = withBoth[i]; const B = withBoth[j];
            if (!A.bad || !B.bad || A.sg !== B.sg || A.rank !== B.rank || A.routeNo !== B.routeNo) continue;
            if (lenNear(A.geo, B.attr) && lenNear(B.geo, A.attr)) { swaps.push({ a: A, b: B }); swapped.add(A); swapped.add(B); }
        }
    }
    const lengthItems = [];
    for (const x of withBoth) if (x.bad && !swapped.has(x)) lengthItems.push({ rdid: x.rdid, label: label(x), attrM: Math.round(x.attr), geoM: Math.round(x.geo), reason: `지도 선 ${Math.round(x.geo).toLocaleString()}m ≠ 연장 ${Math.round(x.attr).toLocaleString()}m (${Math.round((Math.abs(x.geo - x.attr) / x.attr) * 100)}% 차이)` });
    const swapItems = swaps.map(({ a, b }) => ({
        rdid: a.rdid, label: `${label(a)} ↔ ${label(b)}`,
        reason: `${a.sect}구간: 연장 ${Math.round(a.attr).toLocaleString()}m인데 선 ${Math.round(a.geo).toLocaleString()}m / ${b.sect}구간: 연장 ${Math.round(b.attr).toLocaleString()}m인데 선 ${Math.round(b.geo).toLocaleString()}m — 선을 맞바꾸면 둘 다 맞습니다`,
    }));

    // 시설물 위치(sect_st, km)가 구간 연장을 넘는 경우 — 서로 바뀐 구간은 위 항목이 설명하므로 뺀다
    const bySect = new Map(secs.map((x) => [`${x.sg}|${x.rank}|${x.routeNo}|${x.sect}`, x]));
    const beyond = [];
    for (const l of LAYERS) {
        if (OFF_ROUTE_SKIP.has(l.table)) continue;
        let q;
        try {
            const p = [];
            q = await pool.query(
                `SELECT DISTINCT ON (road_rank, road_no, sect, sigungu_code) road_rank, road_no, sect, sigungu_code, ${l.pkColumn} AS pk, sect_st
                   FROM ${l.table} WHERE sect_st IS NOT NULL AND sect_st > 0${scope(user, p)}
                  ORDER BY road_rank, road_no, sect, sigungu_code, sect_st DESC`, p
            );
        } catch (e) { continue; } // sect_st 칸이 없는 표
        for (const r of q.rows) {
            const sec = bySect.get(`${r.sigungu_code || ''}|${r.road_rank}|${r.road_no}|${r.sect}`) || bySect.get(`|${r.road_rank}|${r.road_no}|${r.sect}`);
            if (!sec || !(sec.attr > 0) || swapped.has(sec)) continue;
            if (Number(r.sect_st) * 1000 > sec.attr * 1.1 + 100) {
                beyond.push({ table: l.table, kind: KIND.get(l.table) || l.table, rdid: r.pk, label: label(sec), reason: `연장 ${Math.round(sec.attr).toLocaleString()}m인데 위치가 시점에서 ${Number(r.sect_st)}km` });
            }
        }
    }

    // 500m 구간선의 끝(km)이 연장과 다른 경우
    const sp = [];
    const sectors = await pool.query(
        `SELECT road_rank_code, road_no, sect, sigungu_code, MAX(sect_ed) AS max_ed, COUNT(*)::int AS n
           FROM road_sectors WHERE true${scope(user, sp)} GROUP BY 1,2,3,4`, sp
    );
    const sectorItems = [];
    for (const r of sectors.rows) {
        const sec = bySect.get(`${r.sigungu_code || ''}|${r.road_rank_code}|${r.road_no}|${r.sect}`);
        if (!sec || !(sec.attr > 0) || r.max_ed == null) continue;
        const endM = Number(r.max_ed) * 1000;
        if (Math.abs(endM - sec.attr) > Math.max(LEN_MIN_DIFF_M * 5, sec.attr * LEN_TOLERANCE)) {
            sectorItems.push({ rdid: sec.rdid, label: label(sec), reason: `500m 구간선 ${r.n}개는 ${Number(r.max_ed)}km까지인데 연장은 ${(sec.attr / 1000).toFixed(3)}km` });
        }
    }
    return {
        checked: withBoth.length,
        length: { total: lengthItems.length + swapItems.length, items: [...swapItems.map((x) => ({ ...x, swap: true })), ...lengthItems].slice(0, MAX_ITEMS) },
        beyond: { total: beyond.length, items: beyond.slice(0, MAX_ITEMS) },
        sectors: { total: sectorItems.length, items: sectorItems.slice(0, MAX_ITEMS) },
    };
}

async function runChecks({ user, thresholdM, onProgress }) {
    const startedAt = Date.now();
    if (onProgress) onProgress('중복 노선 점검', 0, 3);
    const duplicateRoutes = await checkDuplicateRoutes(user);
    if (onProgress) onProgress('시설물 ID 점검', 1, 3);
    const ids = await checkIds(user);
    const offRoute = await checkOffRoute(user, thresholdM, onProgress);
    const consistency = await checkSectionConsistency(user);
    return { generatedAt: new Date().toISOString(), elapsedMs: Date.now() - startedAt, duplicateRoutes, offRoute, ids, consistency };
}

module.exports = { runChecks, checkDuplicateRoutes, checkOffRoute, checkIds, checkSectionConsistency, KIND };
