// 납품 폴더 밖에 놓인 구간 도면(500_P/500_Y/500_U, CONT)을 어느 구간에 붙일지 정하는 계획을 만든다.
//
// 도면 파일명에는 노선번호4 + 구간2자리만 있어서(예: 010201100500P) 구간번호가 001/101처럼 앞 자리만 다른
// 도로(농어촌도로 중복 순번 규칙)는 파일명만으로 구분할 수 없다. 그래서 다음 순서로 정한다.
//   1) 도면이 관리번호 폴더(예: 415902026102101/500_P) 안에 있으면 그 폴더의 구간으로 확정한다(내려받기 형식).
//   2) 후보 구간이 하나뿐이면 그 구간.
//   3) 후보가 둘 이상이면 "도면 묶음"(폴더 + 노선 + 구간2자리)으로 모아 사용자가 고르게 한다.
//      읍면 폴더 이름(양감면 ↔ 납품 폴더 양감0102)으로 미리 골라 둘 수 있으면 기본값으로 쓴다.
// DB를 직접 보지 않는다(후보 목록을 받아서 계산만 한다) — 미리보기와 확정이 같은 계산을 쓴다.
const path = require('path');
const { findLooseDrawingFiles } = require('./bulkImportAttachments');
const { parseDrawingFilename } = require('./routeFileNaming');

const LOOSE_DIR_RE = /^(500_[A-Za-z]|CONT)$/i;

function normRoute(v) {
    const n = Number(v);
    return Number.isFinite(n) ? String(n) : String(v);
}
function sameRoute(a, b) { return normRoute(a) === normRoute(b); }
// 구간번호 끝 두 자리(도면 파일명에 들어 있는 값): 001 → 1, 101 → 1, 110 → 10
function sectTail(sect) { return Number(sect) % 100; }

// 후보 구간 목록을 만든다. packageSections: 이번 납품에 들어 있는 구간 [{ routeNo, sect, name, root }],
// dbSections: 서버에 이미 있는 구간 [{ routeNo, sect, name }]. 같은 (노선번호, 구간)은 이번 납품 것이 우선한다.
// root가 납품(관리번호) 폴더이고 그 위 폴더(예: 양감0102)가 extractDir 밑에 있으면 별칭(alias)으로 쓴다.
function collectCandidates({ packageSections, dbSections, extractDir }) {
    const map = new Map();
    const keyOf = (routeNo, sect) => `${normRoute(routeNo)}|${String(sect).padStart(3, '0')}`;
    for (const s of dbSections || []) {
        map.set(keyOf(s.routeNo, s.sect), {
            routeNo: String(s.routeNo), sect: String(s.sect).padStart(3, '0'), name: s.name || '', alias: s.alias || null, source: 'db',
        });
    }
    for (const s of packageSections || []) {
        let alias = null;
        if (s.root && extractDir) {
            const parent = path.dirname(s.root);
            if (path.resolve(parent) !== path.resolve(extractDir)) alias = path.basename(parent);
        }
        map.set(keyOf(s.routeNo, s.sect), {
            routeNo: String(s.routeNo), sect: String(s.sect).padStart(3, '0'), name: s.name || '', alias, source: 'package',
        });
    }
    return [...map.values()];
}

// 도면이 들어 있는 폴더 중 관리번호(숫자 15~16자리) 폴더가 있으면 그 노선번호/구간. (내려받기 ZIP 형식)
function mgmtFolderOf(extractDir, filePath) {
    const rel = path.relative(extractDir, path.dirname(filePath)).split(path.sep);
    for (let i = rel.length - 1; i >= 0; i--) {
        const name = rel[i];
        if (/^\d{15,16}$/.test(name)) {
            const routeDigits = name.length === 15 ? name.slice(9, 12) : name.slice(9, 13);
            return { routeNo: routeDigits.padStart(4, '0'), sect: name.slice(-3) };
        }
    }
    return null;
}

// 읍면 폴더 이름: 도면 폴더 경로에서 숫자뿐이 아닌 마지막 조각(41590/양감면 → 양감). 없으면 null.
function areaNameOf(groupDir) {
    const segs = String(groupDir || '').split('/').filter(Boolean).reverse();
    for (const seg of segs) {
        if (/^\d+$/.test(seg)) continue;
        if (/^(500_[A-Za-z]|CONT|ETC|LAYER)$/i.test(seg)) continue;
        const stripped = seg.replace(/[읍면동리]$/, '');
        if (stripped.length >= 2) return stripped;
    }
    return null;
}

// 후보 중 읍면 이름으로 고를 수 있는 것: { pick, conflict }. pick이 null이면 정하지 못한 것.
function suggestByArea(areaName, cands) {
    if (!areaName) return { pick: null, conflict: false };
    const matched = cands.filter((c) => c.alias && c.alias.startsWith(areaName));
    if (matched.length === 1) return { pick: matched[0], conflict: false };
    if (matched.length === 0) {
        const noAlias = cands.filter((c) => !c.alias);
        const hasAlias = cands.some((c) => c.alias);
        // 이번 납품의 다른 읍면 도로만 남고 서버에 이미 있던 도로가 하나뿐이면, 그 도로의 도면으로 본다.
        if (hasAlias && noAlias.length === 1) return { pick: noAlias[0], conflict: false };
        if (hasAlias && noAlias.length === 0) return { pick: null, conflict: true }; // 읍면이 맞는 후보가 없다
    }
    return { pick: null, conflict: false };
}

const toPosix = (p) => p.split(path.sep).join('/');

function candidateLabel(c) {
    const where = c.source === 'package' ? '이번 납품' : '서버에 이미 있음';
    return `${c.sect}${c.name ? ' ' + c.name : ''} (${where}${c.alias ? ' · ' + c.alias : ''})`;
}

// choices: { [groupKey]: '101' | '' }  — ''은 "붙이지 않음". 값이 없으면 기본값(읍면으로 고른 값)을 쓴다.
// 반환: { items: [{ path, name, sectOverride, skip, reason }], groups: [선택이 필요한 묶음] }
function buildDrawingPlan({ extractDir, candidates, choices }) {
    const files = findLooseDrawingFiles(extractDir);
    const items = [];
    const groups = new Map();
    const picked = choices || {};

    for (const filePath of files) {
        const name = path.basename(filePath);
        const info = parseDrawingFilename(name);
        if (!info) { items.push({ path: filePath, name, sectOverride: null }); continue; } // 이름을 못 읽는 파일은 기존 처리(인식 못함)로
        const sect2 = info.sect.slice(-2);
        const cands = candidates.filter((c) => sameRoute(c.routeNo, info.routeNo) && sectTail(c.sect) === Number(sect2));

        const mgmt = mgmtFolderOf(extractDir, filePath);
        if (mgmt && sameRoute(mgmt.routeNo, info.routeNo)) {
            // 폴더가 확정하지만, 파일명의 구간 끝 두 자리와 폴더 구간의 끝 두 자리가 다르면 도면이 다른 구간 폴더에 들어간 것일 수 있다.
            // 붙이는 동작은 그대로 두고(기존 납품 호환) 알림만 남긴다.
            const folderMismatch = sectTail(mgmt.sect) !== Number(sect2);
            items.push({ path: filePath, name, sectOverride: mgmt.sect, ...(folderMismatch ? { folderMismatch: { fileSect2: sect2, folderSect: mgmt.sect } } : {}) });
            continue;
        }
        if (!cands.length) { items.push({ path: filePath, name, sectOverride: null }); continue; }

        // 이 도면이 들어 있는 "도면 폴더(500_P 등)"의 위 폴더
        const rel = path.relative(extractDir, path.dirname(filePath)).split(path.sep);
        let cut = rel.length;
        for (let i = rel.length - 1; i >= 0; i--) if (LOOSE_DIR_RE.test(rel[i])) { cut = i; break; }
        const groupDir = toPosix(rel.slice(0, cut).join('/'));
        const area = areaNameOf(groupDir);
        const sug = suggestByArea(area, cands);

        if (cands.length === 1 && !sug.conflict) {
            // 후보가 하나뿐이고 읍면이 어긋나지도 않으면 그대로 붙인다(기존 동작).
            items.push({ path: filePath, name, sectOverride: cands[0].sect });
            continue;
        }

        const key = `${groupDir}|${normRoute(info.routeNo)}|${sect2}`;
        if (!groups.has(key)) {
            const grp = {
                key, folder: groupDir || '(최상위)', area, routeNo: info.routeNo, sect2, fileCount: 0,
                candidates: cands.map((c) => ({ sect: c.sect, label: candidateLabel(c) })),
                suggested: sug.pick ? sug.pick.sect : null,
                suggestedBy: sug.pick ? 'folder' : null, // 'folder'(읍면 폴더 이름) | 'geometry'(도면 위치, lib/looseDrawingGeom.js)
            };
            // 도면 위치로 구간을 가려낼 때 볼 파일들(화면으로 보내는 JSON에는 싣지 않는다)
            Object.defineProperty(grp, 'samples', { value: [], enumerable: false, writable: true });
            groups.set(key, grp);
        }
        const g = groups.get(key);
        g.fileCount++;
        if (g.samples.length < 200) g.samples.push({ path: filePath, name });
        let chosen;
        if (Object.prototype.hasOwnProperty.call(picked, key)) chosen = picked[key];
        else chosen = g.suggested; // 기본값(없으면 null → 인식 못함으로 남긴다)
        if (chosen === '') items.push({ path: filePath, name, skip: true, reason: '붙이지 않음으로 선택됨' });
        else if (chosen && g.candidates.some((c) => c.sect === chosen)) items.push({ path: filePath, name, sectOverride: chosen, groupKey: key });
        // 정하지 못한 도면은 옛 방식(파일명 2자리 → 001)으로 붙이지 않고 건너뛴다 — 다른 도로에 잘못 붙는 것보다 "인식 못함"으로 남기는 편이 낫다.
        else items.push({ path: filePath, name, skip: true, groupKey: key, reason: '붙일 구간을 정하지 못했습니다(후보 구간이 여럿) — 확인 화면에서 구간을 고르거나 관리번호 폴더 안에 넣어 올리세요' });
    }
    return { items, groups: [...groups.values()], mismatches: summarizeFolderMismatches(items) };
}

// 폴더 구간과 파일명 구간이 어긋난 도면을 (노선·파일명 구간·폴더 구간)별로 묶는다. 같은 문제가 수십 건씩 나오므로 한 줄로 보여 주려는 것.
function summarizeFolderMismatches(items) {
    const map = new Map();
    for (const it of items) {
        if (!it.folderMismatch) continue;
        const info = parseDrawingFilename(it.name);
        const key = `${normRoute(info.routeNo)}|${it.folderMismatch.fileSect2}|${it.folderMismatch.folderSect}`;
        if (!map.has(key)) map.set(key, { routeNo: info.routeNo, fileSect2: it.folderMismatch.fileSect2, folderSect: it.folderMismatch.folderSect, count: 0, examples: [] });
        const g = map.get(key);
        g.count++;
        if (g.examples.length < 3) g.examples.push(it.name);
    }
    return [...map.values()];
}

function mismatchMessage(g) {
    return `구간 도면 ${g.count}건: 파일명은 노선 ${Number(g.routeNo)}의 구간 ${g.fileSect2}인데 구간 ${g.folderSect} 폴더 안에 들어 있습니다 — 다른 구간 폴더에 잘못 넣은 것이 아닌지 확인하세요 (예: ${g.examples.join(', ')})`;
}

// 서버 DB의 구간 + 파싱한 납품의 구간으로 후보 목록을 만든다(미리보기·확정 공용). DB 조회에 실패하면 납품 구간만으로 계속한다.
async function candidatesFromParsed(parsed, extractDir, sigunguCode) {
    let dbSections = [];
    try {
        const pool = require('../db');
        const { rows } = await pool.query(
            `SELECT route_no, sect, route_name, delivery_code FROM road_sections WHERE ($1::text IS NULL OR sigungu_code IS NULL OR sigungu_code = $1)`,
            [sigunguCode || null]
        );
        // 서버에는 읍면/폴더 이름이 저장돼 있지 않으므로, 일괄등록 이력(되돌리지 않은 것)에 남은
        // "관리번호 → 올릴 때의 폴더 이름(예: 양감0102)"을 별칭으로 쓴다. 새 컬럼 없이 읍면 자동 매칭이 된다.
        const aliasByCode = new Map();
        try {
            const hist = await pool.query(
                `SELECT source_label, detail FROM bulk_import_batches WHERE status = 'applied' AND undone_at IS NULL ORDER BY id ASC`
            );
            for (const h of hist.rows) {
                const label = String(h.source_label || '').trim();
                for (const r of (h.detail && h.detail.routes) || []) {
                    if (!r || !r.ok || !r.code) continue;
                    // 읍면 폴더 이름(area)이 이력에 있으면 그것, 없으면 올릴 때의 이름(label). 다만 ZIP 파일 이름이나 숫자뿐인 이름은
                    // 읍면을 알려 주지 않으므로, 앞선 등록에서 알아낸 읍면 이름을 덮어쓰지 않는다.
                    const area = r.area ? String(r.area) : null;
                    const labelUseful = label && !/^\d+$/.test(label) && !/\.zip$/i.test(label);
                    const val = area || (labelUseful ? label : null);
                    if (val) aliasByCode.set(String(r.code), val);
                }
            }
        } catch (e) { /* 이력 테이블이 없으면 별칭 없이 진행 */ }
        dbSections = rows.map((r) => ({
            routeNo: r.route_no, sect: r.sect, name: r.route_name, alias: aliasByCode.get(String(r.delivery_code || '')) || null,
        }));
    } catch (e) {
        console.error('[looseDrawingPlan] 서버 구간 목록을 읽지 못했습니다:', e.message);
    }
    const packageSections = (parsed.sectionRecords || []).map((sr) => ({
        routeNo: sr.row.road_no, sect: sr.row.sect, name: sr.row.road_name, root: sr.deliveryRoot,
    }));
    return collectCandidates({ packageSections, dbSections, extractDir });
}

module.exports = { mismatchMessage, collectCandidates, candidatesFromParsed, buildDrawingPlan, areaNameOf, sectTail };
