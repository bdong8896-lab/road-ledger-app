// 도로대장 조서(국토부 표준서식 엑셀)를 "이미 읽어 둔 데이터"로 만든다 — DB를 쓰지 않는다.
// 서버(officialLedgerZip.js)는 DB에서 읽은 행으로, 납품 검수 프로그램(ledgerFromDelivery.js)은 납품 파일(DBF)에서
// 읽은 행으로 같은 함수를 불러 쓰므로 두 곳의 조서가 똑같은 모양으로 나온다.
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const { buildSummarySheets } = require('./officialLedgerForm');
const { buildFacilitySheets } = require('./officialLedgerFacilitySheets');
const { buildRemainingSheets } = require('./officialLedgerFacilitySheets2');
const { buildBridgeTunnelSheets } = require('./officialLedgerBridgeTunnel');

// 부속시설 gov_* 테이블은 road_sections와 FK가 아니라 (road_rank, road_no, sect) 업무키로 매칭한다
// (routes/sections.js의 FACILITY_TABLE_MAP 주석과 동일한 규칙).
const FACILITY_TABLES = {
    signs: 'gov_sign',
    streetLights: 'gov_street_light',
    signalLamps: 'gov_signal_lamp',
    soundProofings: 'gov_sound_proofing',
    streetTrees: 'gov_street_tree',
};

// officialLedgerFacilitySheets2.js가 다루는 15종 — 대부분 sect_st(위치)로 정렬하지만
// gov_landuse(도로구역)만 필지 단위라 위치 컬럼이 없어 rdid로 정렬한다.
const FACILITY_TABLES_2 = {
    xpoints: 'gov_xpoint',
    xrails: 'gov_xrail',
    slopes: 'gov_slope',
    stopbays: 'gov_stopbay',
    sides: 'gov_side',
    stones: 'gov_stone',
    walls: 'gov_wall',
    boxPipes: 'gov_box_pipe',
    medianStrips: 'gov_median_strip',
    noris: 'gov_nori',
    defences: 'gov_defence',
    dipEqps: 'gov_dip_eqp',
    pathways: 'gov_pathway',
    realnths: 'gov_realnth',
    landuses: 'gov_landuse',
};
// 정렬 기준 컬럼 — 대부분 sect_st(위치)지만 예외가 있다: gov_xpoint는 위치가
// sect_st_km, gov_landuse(도로구역)는 필지 단위라 위치 컬럼 자체가 없다(rdid로 대체).
const ORDER_COLUMN_OVERRIDES = {
    gov_xpoint: 'sect_st_km NULLS LAST',
    gov_landuse: 'rdid',
};
const BRIDGE_TUNNEL_TABLES = { bridges: 'gov_bridge', tunnels: 'gov_tunnel' };

// section: road_sections 행(rdid, road_rank_code/name, route_no/name, sect, mco_name, s_point, e_point, length_m, width_m, remarks ...)
// data: { gs: gov_section 행|null, facility: {키: 행[]}(FACILITY_TABLES), facility2: {키: 행[]}(FACILITY_TABLES_2), bridges: 행[], tunnels: 행[] }
// 검수 프로그램(delivery-checker)에서 만든 조서인지, 어느 빌드에서 나왔는지 추적하는 숨은 식별자 —
// 엑셀 "속성 > 고급 속성"의 관리자(manager) 칸에 조용히 들어간다(시트 화면에는 안 보임). 이 함수는
// 서버(DB용 조서)에서도 똑같이 쓰이는데, 서버 쪽엔 이 파일이 없으니 그냥 조용히 건너뛴다.
function readCheckerWatermark() {
    try {
        // .replace(...): 이 파일을 쓰는 쪽(예: PowerShell)이 UTF-8 BOM을 붙여도 JSON.parse가 깨지지 않게.
        const text = fs.readFileSync(path.join(__dirname, '..', 'watermark.json'), 'utf8').replace(/^﻿/, '');
        return JSON.parse(text);
    } catch (e) { return null; }
}

function buildWorkbookFromData(section, data) {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = '도로대장시스템';
    workbook.created = new Date();
    const watermark = readCheckerWatermark();
    if (watermark && watermark.buildId) workbook.manager = watermark.buildId;
    buildSummarySheets(workbook, section, data.gs || null);
    buildFacilitySheets(workbook, section, data.facility || {});
    buildRemainingSheets(workbook, section, data.facility2 || {});
    buildBridgeTunnelSheets(workbook, section, data.bridges || [], data.tunnels || []);
    return workbook;
}

module.exports = { buildWorkbookFromData, FACILITY_TABLES, FACILITY_TABLES_2, ORDER_COLUMN_OVERRIDES, BRIDGE_TUNNEL_TABLES };
