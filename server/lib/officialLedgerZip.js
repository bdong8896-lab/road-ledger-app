// 도로대장 조서(구간/호선/관할 전체) 다운로드 — 예전엔 관할 내 모든 구간을
// 표 형태로 하나의 워크북에 몰아 넣었지만(ledgerReport.js), 실제 시군에서
// 쓰는 조서는 국토부 표준서식으로 "구간 하나 = 워크북 하나"다
// (officialLedgerForm.js). 그래서 구간마다 서식 워크북을 만들고
// sectionExport.js와 같은 방식(adm-zip)으로 묶어서 한 번에 내려준다.
const AdmZip = require('adm-zip');
const pool = require('../db');
const { getMcoNameByCode } = require('./managingAgencies');
const { buildWorkbookFromData, FACILITY_TABLES, FACILITY_TABLES_2, ORDER_COLUMN_OVERRIDES, BRIDGE_TUNNEL_TABLES } = require('./officialLedgerBuild');

function safeFileNamePart(s) {
    return String(s || '').replace(/[/\\:*?"<>|]/g, '_').trim();
}

async function fetchByTableMap(tableMap, section) {
    const entries = await Promise.all(
        Object.entries(tableMap).map(async ([key, table]) => {
            const orderCol = ORDER_COLUMN_OVERRIDES[table] || 'sect_st NULLS LAST';
            const { rows } = await pool.query(
                `SELECT * FROM ${table} WHERE road_rank = $1 AND road_no = $2 AND sect = $3
                   AND (sigungu_code IS NOT DISTINCT FROM $4 OR sigungu_code IS NULL) ORDER BY ${orderCol}`,
                [section.road_rank_code, section.route_no, section.sect, section.sigungu_code || null]
            );
            return [key, rows];
        })
    );
    return Object.fromEntries(entries);
}

// gov_section = GOV_LAYER_MAP A0020000("01.도로대장총괄") — SHP를 그대로 적재한
// 테이블로, 총괄1/2 시트의 numbered 항목 대부분(노선지정일~유료도로)이 여기 있다.
async function fetchGovSection(section) {
    const { rows } = await pool.query(
        'SELECT * FROM gov_section WHERE road_rank = $1 AND road_no = $2 AND sect = $3 AND (sigungu_code IS NOT DISTINCT FROM $4 OR sigungu_code IS NULL)',
        [section.road_rank_code, section.route_no, section.sect, section.sigungu_code || null]
    );
    return rows[0] || null;
}

// sections: road_sections 행 배열 — 어느 범위(구간 하나/호선 전체/관할 전체)를
// 내려줄지는 호출부(routes/sections.js)가 미리 걸러서 넘겨준다(이 함수는
// 그 범위를 몰라도 됨 — 받은 구간들로만 조서를 만든다).
// 구간 하나의 국토부 표준서식 워크북을 만든다 — buildOfficialLedgerZip(zip 여러
// 구간)과 미리보기(새창에서 구간 1개만 확인, routes/sections.js의
// /ledger-report-preview)가 이 함수를 공유한다.
async function buildSectionWorkbook(sectionRow) {
    // road_sections.mco_name 은 올릴 때 코드표에 없던 코드(예: 납품 값 58950)면 비어 저장된다.
    // 이후 코드표에 추가돼도 DB 값은 그대로라, 조서를 만들 때 비어 있으면 코드로 다시 찾는다.
    const section = sectionRow.mco_name || !sectionRow.mco_code
        ? sectionRow
        : { ...sectionRow, mco_name: getMcoNameByCode(sectionRow.mco_code) || sectionRow.mco_name };
    const gs = await fetchGovSection(section);
    const facility = await fetchByTableMap(FACILITY_TABLES, section);
    const facility2 = await fetchByTableMap(FACILITY_TABLES_2, section);
    const { bridges, tunnels } = await fetchByTableMap(BRIDGE_TUNNEL_TABLES, section);
    return buildWorkbookFromData(section, { gs, facility, facility2, bridges, tunnels });
}

async function buildOfficialLedgerZip(sections) {
    const zip = new AdmZip();
    const usedNames = new Set();
    for (const section of sections) {
        const workbook = await buildSectionWorkbook(section);
        const buffer = await workbook.xlsx.writeBuffer();

        // 노선(route_name)마다 zip 안에 폴더를 하나씩 만들고, 그 안에 구간별 xlsx를 넣는다.
        // 폴더 밖으로 파일만 꺼내도 어느 노선인지 알 수 있게 파일명에도 노선명을 반복해서 적는다.
        const routeLabel = safeFileNamePart(section.route_name) || section.rdid;
        const sectLabel = section.sect ? `${section.sect}구간` : section.rdid;
        let name = `${routeLabel}/${routeLabel}_${sectLabel}.xlsx`;
        // 같은 노선 안에서 구간명이 중복될 수 있어(예: 같은 구간, 다른 관리기관) rdid로 구분한다.
        if (usedNames.has(name)) name = `${routeLabel}/${routeLabel}_${sectLabel}_${section.rdid}.xlsx`;
        usedNames.add(name);

        zip.addFile(name, Buffer.from(buffer));
    }

    return zip.toBuffer();
}

module.exports = { buildOfficialLedgerZip, buildSectionWorkbook };
