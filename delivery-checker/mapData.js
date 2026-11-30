// 검수한 납품 파일의 도형(SHP)을 지도 화면에 넘길 자료로 만든다 — 서버·DB 없이, 파싱 결과(parsed)만 쓴다.
// 도형은 파싱할 때 이미 EPSG:4326(경위도)으로 바뀌어 있다. 검수에서 걸린 도형에는 표시(flags)를 달아 지도에서 빨갛게 보여 준다.
const { GOV_LAYER_GEOM, GEOM_KIND_LABEL, geomKindOf } = require('../server/lib/govLayerGeom');
const { getTableLabels } = require('../server/lib/schemaLabels');

// 지적 표시(비트): 지도에서 빨갛게 칠하고, 눌렀을 때 이유를 알려 준다
const FLAG = { GEOM: 1, DUP: 2, CODE: 4, NN: 8, ROUTE: 16 };
const FLAG_TEXT = {
    [FLAG.GEOM]: '도형 종류가 표준과 다름', [FLAG.DUP]: 'ID 중복', [FLAG.CODE]: '코드표에 없는 값',
    [FLAG.NN]: '필수값이 비어 있음', [FLAG.ROUTE]: '노선번호·구간이 관리번호와 다름',
};

// 관리번호 15자리 = 관리기관(5) + 연도(4) + 노선번호(3) + 구간(3) — 파서의 관리번호 점검과 같은 기준
function routeFromDeliveryCode(code) {
    const s = String(code || '');
    return /^\d{15}$/.test(s) ? { roadNo: Number(s.slice(9, 12)), sect: s.slice(12, 15) } : null;
}
function routeMismatch(row, expected) {
    if (!expected) return false;
    if (!isBlankValue(row.road_no)) {
        const n = Number(row.road_no);
        if (Number.isFinite(n) && n < 1000 && n !== expected.roadNo) return true;
    }
    if (!isBlankValue(row.sect)) {
        const s = String(row.sect).trim();
        if (/^\d+$/.test(s) && s.padStart(3, '0') !== expected.sect) return true;
    }
    return false;
}
function isBlankValue(v) { return v === null || v === undefined || String(v).trim() === ''; }
const MAX_FEATURES_PER_LAYER = 20000; // 레이어 하나에 이보다 많으면 문제 도형을 먼저, 나머지는 앞에서부터 그린다(화면이 느려지지 않게)

function isBlank(v) { return v === null || v === undefined || String(v).trim() === ''; }

// 구간(납품 폴더) 하나의 레이어별 도형 목록. index = 구간 목록의 순번(조서와 같음). 없는 순번이면 null.
function buildMapData(parsed, index) {
    const sec = parsed.integrity.sections[index];
    if (!sec) return null;
    const root = sec._root;
    const layers = [];
    for (const layer of parsed.layers) {
        const recs = layer.newRecords.filter((r) => r.deliveryRoot === root);
        if (!recs.length) continue;
        const pkOf = (r) => (isBlank(r.row[layer.pkColumn]) ? null : String(r.row[layer.pkColumn]).trim());
        const pkCount = new Map();
        for (const r of recs) { const pk = pkOf(r); if (pk) pkCount.set(pk, (pkCount.get(pk) || 0) + 1); }
        const nnPks = new Set(layer.nnDefects.map((d) => d.pk));
        const codePks = new Set(layer.codeDefects.map((d) => d.pk)); // 코드표 지적은 상한까지만 담겨 있다(많으면 일부만 빨갛게 보인다)
        const expected = GOV_LAYER_GEOM[layer.code] || null;
        const expectedRoute = routeFromDeliveryCode(sec.deliveryCode);

        const flagged = []; const normal = [];
        let noGeom = 0; let flaggedCount = 0;
        recs.forEach((r, i) => {
            if (!r.geom) { noGeom++; return; }
            const pk = pkOf(r);
            let flags = 0;
            if (expected && geomKindOf(r.geom) !== expected) flags |= FLAG.GEOM;
            if (pk && pkCount.get(pk) > 1) flags |= FLAG.DUP;
            if (pk && codePks.has(pk)) flags |= FLAG.CODE;
            if (pk && nnPks.has(pk)) flags |= FLAG.NN;
            if (routeMismatch(r.row, expectedRoute)) flags |= FLAG.ROUTE;
            if (flags) flaggedCount++;
            (flags ? flagged : normal).push({ i, g: r.geom, f: flags });
        });
        const all = flagged.concat(normal);
        layers.push({
            code: layer.code, name: layer.koreanName, kind: expected, kindLabel: expected ? GEOM_KIND_LABEL[expected] : null,
            total: recs.length, noGeom, flagged: flaggedCount,
            truncated: Math.max(0, all.length - MAX_FEATURES_PER_LAYER),
            crsUnmatched: !!(layer.crs && !layer.crs.matched),
            features: all.slice(0, MAX_FEATURES_PER_LAYER),
        });
    }
    // 레이어 이름 앞의 번호(01.도로대장총괄, 02.교량 …) 순서로 늘어놓는다. 번호가 없는 것은 맨 뒤에 레이어 코드순.
    const numOf = (l) => { const m = /^\s*(\d+)/.exec(l.name || ''); return m ? Number(m[1]) : Infinity; };
    layers.sort((a, b) => (numOf(a) - numOf(b)) || String(a.code).localeCompare(String(b.code)));
    return { index, deliveryCode: sec.deliveryCode, roadName: sec.roadName, sect: sec.sect, flagText: FLAG_TEXT, layers };
}

// 도형 하나를 눌렀을 때 보여 줄 속성. layerCode = 레이어 코드, i = buildMapData 의 features[].i
function mapFeatureInfo(parsed, index, layerCode, i) {
    const sec = parsed.integrity.sections[index];
    const layer = sec && parsed.layers.find((l) => l.code === layerCode);
    if (!layer) return null;
    const recs = layer.newRecords.filter((r) => r.deliveryRoot === sec._root);
    const rec = recs[i];
    if (!rec) return null;
    const labels = getTableLabels(layer.table);
    const attrs = Object.entries(rec.row)
        .filter(([, v]) => !isBlank(v))
        .map(([k, v]) => ({ field: k, label: labels[k] || '', value: String(v).trim() }));
    const pk = isBlank(rec.row[layer.pkColumn]) ? null : String(rec.row[layer.pkColumn]).trim();
    return { layer: layer.koreanName, code: layer.code, pk, attrs };
}

module.exports = { buildMapData, mapFeatureInfo, FLAG, FLAG_TEXT };
