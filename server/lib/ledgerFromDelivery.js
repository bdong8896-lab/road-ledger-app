// 납품 파일(DBF)에서 읽은 레코드로 도로대장 조서(국토부 표준서식 엑셀)를 만든다 — 서버 DB 없이, 검수 프로그램에서 쓴다.
// 서버의 조서(officialLedgerZip.js, DB에서 읽은 행)와 같은 서식 코드(officialLedgerBuild.js)를 그대로 쓰므로 모양이 같다.
// 차이점: 서버는 "그 구간에 등록된 모든 데이터"로 만들지만, 여기서는 "이번 납품 파일에 든 데이터"로만 만든다
// (그래서 납품 파일이 서버에 올라가면 어떤 조서가 나올지를 미리 볼 수 있다).
const { buildWorkbookFromData, FACILITY_TABLES, FACILITY_TABLES_2, ORDER_COLUMN_OVERRIDES, BRIDGE_TUNNEL_TABLES } = require('./officialLedgerBuild');
const { ROAD_RANK_NAME_BY_CODE } = require('./roadRank');

function numOrNull(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

// 서버 조서와 같은 정렬(DB의 ORDER BY ... NULLS LAST)
function sortRows(rows, table) {
    const col = (ORDER_COLUMN_OVERRIDES[table] || 'sect_st NULLS LAST').split(' ')[0];
    const val = (r) => (col === 'rdid' ? (r[col] ?? '') : numOrNull(r[col]));
    return rows.slice().sort((a, b) => {
        const x = val(a); const y = val(b);
        if (x === null && y === null) return 0;
        if (x === null) return 1;
        if (y === null) return -1;
        return typeof x === 'string' ? x.localeCompare(y) : x - y;
    });
}

// parsed: parseDelivery() 결과. mcoNameOf: 관리기관 코드 → 이름(없으면 null을 돌려주는 함수).
// 조서를 만들 수 있는 구간(납품 폴더) 목록 — 화면에 보여 줄 정보만(레코드는 담지 않는다).
function listLedgerSections(parsed) {
    // 같은 관리번호가 여러 폴더에 있을 수 있어(파일명 오류 등) 구간은 관리번호가 아니라 목록 순번(index)으로 가리킨다.
    return parsed.integrity.sections.map((s, index) => ({
        index, deliveryCode: s.deliveryCode, roadName: s.roadName, roadNo: s.roadNo, sect: s.sect, hasSection: s.hasSection,
        fileName: ledgerFileName(s),
    }));
}

function safePart(s) {
    return String(s || '').replace(/[/\\:*?"<>|]/g, '_').trim();
}
function ledgerFileName(s) {
    const name = safePart(s.roadName) || safePart(s.deliveryCode);
    return `${name}_${s.sect ? s.sect + '구간' : safePart(s.deliveryCode)}_도로대장조서(검수용).xlsx`;
}

// 이 납품 폴더(구간)의 조서 워크북. index = listLedgerSections() 목록의 순번. 없는 순번이면 null.
function buildLedgerWorkbook(parsed, index, mcoNameOf = () => null) {
    const sec = parsed.integrity.sections[index];
    if (!sec) return null;
    const root = sec._root;
    const rowsOf = (table) => {
        const layer = parsed.layers.find((l) => l.table === table);
        return layer ? layer.newRecords.filter((r) => r.deliveryRoot === root).map((r) => r.row) : [];
    };

    // 구간 정보(road_sections 행 모양): 도로대장총괄(A0020000)이 있으면 거기서, 없으면 다른 레이어의 공통 칸에서 찾는다.
    const secRec = parsed.sectionRecords.find((r) => r.deliveryRoot === root);
    let base = secRec ? secRec.row : null;
    if (!base) {
        for (const l of parsed.layers) {
            const r = l.newRecords.find((x) => x.deliveryRoot === root && x.row.road_no);
            if (r) { base = r.row; break; }
        }
    }
    base = base || {};
    const roadRankCode = base.road_rank || null;
    const section = {
        rdid: base.rdid || sec.deliveryCode,
        road_rank_code: roadRankCode,
        road_rank_name: ROAD_RANK_NAME_BY_CODE[roadRankCode] || null,
        route_no: base.road_no || sec.roadNo || null,
        route_name: base.road_name || sec.roadName || null,
        sect: base.sect || sec.sect || null,
        mco_code: base.mco || null,
        mco_name: base.mco ? mcoNameOf(base.mco) : null,
        s_point: base.s_point || null,
        e_point: base.e_point || null,
        length_m: numOrNull(base.lenth),
        width_m: numOrNull(base.wid_road),
        remarks: base.remark || null,
        sigungu_code: null,
    };

    const facility = {}; for (const [key, table] of Object.entries(FACILITY_TABLES)) facility[key] = sortRows(rowsOf(table), table);
    const facility2 = {}; for (const [key, table] of Object.entries(FACILITY_TABLES_2)) facility2[key] = sortRows(rowsOf(table), table);
    const bridges = sortRows(rowsOf(BRIDGE_TUNNEL_TABLES.bridges), BRIDGE_TUNNEL_TABLES.bridges);
    const tunnels = sortRows(rowsOf(BRIDGE_TUNNEL_TABLES.tunnels), BRIDGE_TUNNEL_TABLES.tunnels);
    const gs = secRec ? secRec.row : null;
    return buildWorkbookFromData(section, { gs, facility, facility2, bridges, tunnels });
}

module.exports = { listLedgerSections, buildLedgerWorkbook, ledgerFileName };
