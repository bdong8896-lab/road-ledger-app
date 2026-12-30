// 납품 데이터의 위치·완전성 점검 — DB 없이 납품 파일만으로 한다(검수프로그램이 쓴다).
//   1) 구간 선이 같은 길을 왕복하는지(연장이 두 배로 부풀려진 데이터: 2026-12 사창선 0206-001)
//   2) 500m 구간 선이 구간 선 위에 놓여 있는지(위치·방향)
//   3) 완전성: 구간 연장 ↔ 구간 선 길이 ↔ 500m 선 합계, 500m 시점 목록의 빈틈·중복, 평면도·용지도·매설물도 조각이 500m 선과 같은지
//   4) 500m 도면 위치 검증: 도면 안 도로 중심선을 그 구간의 500m 선에 겹쳐 맞는지(lib/sheetFit.js)
// 입력은 모두 이미 읽어 둔 값이다. 파일을 읽는 것은 도면(DXF)뿐이다.
const { readSheetCenterline, fitCenterlineToLonLat } = require('./sheetFit');
const { parseStationFilename } = require('./routeFileNaming');

const RAD = Math.PI / 180;
function hav(a, b) {
    const dl = (b[1] - a[1]) * RAD; const dn = (b[0] - a[0]) * RAD;
    const x = Math.sin(dl / 2) ** 2 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dn / 2) ** 2;
    return 2 * 6371008.8 * Math.asin(Math.sqrt(x));
}
function partsOf(geom) {
    if (!geom) return [];
    if (geom.type === 'LineString') return [geom.coordinates];
    if (geom.type === 'MultiLineString') return geom.coordinates;
    return [];
}
function lineLength(geom) {
    let s = 0;
    for (const p of partsOf(geom)) for (let i = 1; i < p.length; i++) s += hav(p[i - 1], p[i]);
    return s;
}
// 선을 step(m)마다 찍은 점 [{ x, y, s }] (x,y는 시작점 기준 평면 m, s는 선을 따라간 거리 m).
function samplePoints(geom, step) {
    const out = [];
    let carried = 0; let origin = null; let cosLat = 1;
    for (const p of partsOf(geom)) {
        for (let i = 0; i < p.length; i++) {
            if (!origin) { origin = p[i]; cosLat = Math.cos(origin[1] * RAD); }
            if (i === 0) continue;
            const a = p[i - 1]; const b = p[i];
            const segLen = hav(a, b);
            let d = (out.length ? (step - ((carried) % step)) % step : 0);
            while (d <= segLen) {
                const u = segLen ? d / segLen : 0;
                out.push({ x: (a[0] + (b[0] - a[0]) * u - origin[0]) * 111320 * cosLat, y: (a[1] + (b[1] - a[1]) * u - origin[1]) * 111320, s: carried + d });
                d += step;
            }
            carried += segLen;
        }
    }
    return { pts: out, origin, cosLat, total: carried };
}

// 1) 같은 길을 되풀이하는 선인가: 선을 따라 150m 넘게 떨어진 곳이 12m 안에서 다시 지나가는 점의 비율.
function retraceRatio(geom) {
    const { pts } = samplePoints(geom, 20);
    if (pts.length < 20) return 0;
    const cell = 24; const grid = new Map();
    const key = (x, y) => `${Math.floor(x / cell)},${Math.floor(y / cell)}`;
    pts.forEach((p, i) => { const k = key(p.x, p.y); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(i); });
    let overlapped = 0;
    for (let i = 0; i < pts.length; i++) {
        const cx = Math.floor(pts[i].x / cell); const cy = Math.floor(pts[i].y / cell);
        let hit = false;
        for (let dx = -1; dx <= 1 && !hit; dx++) for (let dy = -1; dy <= 1 && !hit; dy++) {
            for (const j of grid.get(`${cx + dx},${cy + dy}`) || []) {
                if (Math.abs(pts[j].s - pts[i].s) > 150 && Math.hypot(pts[j].x - pts[i].x, pts[j].y - pts[i].y) < 12) { hit = true; break; }
            }
        }
        if (hit) overlapped++;
    }
    return overlapped / pts.length;
}

// 점 p([lon,lat])에서 선까지 가장 가까운 거리(m)와 선을 따라간 위치(m).
function projectOnLine(geom, p) {
    let total = 0; let best = Infinity; let bestAlong = 0;
    const cos = Math.cos(p[1] * RAD);
    for (const part of partsOf(geom)) {
        for (let i = 1; i < part.length; i++) {
            const a = part[i - 1]; const b = part[i];
            const segLen = hav(a, b);
            const dx = (b[0] - a[0]) * cos; const dy = b[1] - a[1];
            const l2 = dx * dx + dy * dy;
            let t = l2 ? (((p[0] - a[0]) * cos) * dx + (p[1] - a[1]) * dy) / l2 : 0;
            t = Math.max(0, Math.min(1, t));
            const ex = (a[0] + (b[0] - a[0]) * t - p[0]) * cos; const ey = a[1] + (b[1] - a[1]) * t - p[1];
            const d2 = ex * ex + ey * ey;
            if (d2 < best) { best = d2; bestAlong = total + segLen * t; }
            total += segLen;
        }
    }
    return { dist: Math.sqrt(best) * 111320, along: bestAlong };
}

const normRoute = (v) => String(Number(v));
const sectKey = (routeNo, sect) => `${normRoute(routeNo)}|${String(sect).padStart(3, '0')}`;
const label = (s) => `${s.routeNo}-${s.sect}${s.name ? ' ' + s.name : ''}`;
const km = (m) => (m / 1000).toFixed(2) + 'km';

// sections: [{ routeNo, sect, name, lengthM, geom }]  sectors: [{ routeNo, sect, sectSt, sectEd, sectLen, geom }] (연결을 마친 값)
// drawings: [{ path, name, routeNo, sect }] — 구간이 정해진 500m 도면(파일명에서 측점 km를 읽는다)
// 반환: { sectionLine: [], sectorPosition: [], completeness: [], drawingFit: {...} } 각 항목 { section, message }
function checkDelivery({ sections, sectors, drawings, maxDrawings = 3000 }) {
    const sectionLine = []; const sectorPosition = []; const completeness = [];
    const sectorsBySect = new Map();
    for (const r of sectors) {
        const k = sectKey(r.routeNo, r.sect);
        if (!sectorsBySect.has(k)) sectorsBySect.set(k, []);
        sectorsBySect.get(k).push(r);
    }
    const retraced = new Set();
    for (const s of sections) {
        const k = sectKey(s.routeNo, s.sect);
        const name = label(s);
        const geomLen = lineLength(s.geom);
        // 1) 왕복
        if (geomLen > 0) {
            const ratio = retraceRatio(s.geom);
            if (ratio >= 0.25) {
                retraced.add(k);
                sectionLine.push({ section: name, message: `${name}: 구간 선이 같은 길을 되풀이합니다(선의 ${Math.round(ratio * 100)}%가 되돌아오는 길). 연장 ${Math.round(s.lengthM || geomLen)}m·구간 선 ${Math.round(geomLen)}m가 실제 도로 길이의 두 배일 수 있어 지도의 km 표시가 어긋납니다.` });
            }
        }
        // 3) 연장 ↔ 구간 선
        if (s.lengthM > 0 && geomLen > 0 && Math.abs(geomLen - s.lengthM) > Math.max(30, s.lengthM * 0.03)) {
            completeness.push({ section: name, message: `${name}: 구간 연장 ${Math.round(s.lengthM)}m와 구간 선 길이 ${Math.round(geomLen)}m가 다릅니다.` });
        }
        const secs = (sectorsBySect.get(k) || []).slice().sort((a, b) => a.sectSt - b.sectSt);
        if (!secs.length) continue;
        // 2) 500m 선이 구간 선 위에 있는가
        const posMsgs = []; let reversedCount = 0; let checkedCount = 0;
        for (const piece of secs) {
            const cs = partsOf(piece.geom).flat();
            if (cs.length < 2) continue;
            const samples = [cs[0], cs[Math.floor(cs.length / 2)], cs[cs.length - 1]];
            const dists = samples.map((c) => projectOnLine(s.geom, c));
            if (Math.max(...dists.map((d) => d.dist)) > 30) {
                sectorPosition.push({ section: name, message: `${name}: 500m 구간 ${piece.sectSt.toFixed(1)}~${piece.sectEd.toFixed(1)}km의 선이 구간 선에서 ${Math.round(Math.max(...dists.map((d) => d.dist)))}m 벗어나 있습니다.` });
                continue;
            }
            if (!retraced.has(k)) {
                const a0 = dists[0].along; const a1 = dists[2].along;
                const expSt = piece.sectSt * 1000; const expEd = piece.sectEd * 1000;
                const same = Math.abs(a0 - expSt) <= 100 && Math.abs(a1 - expEd) <= 100;
                const reversed = Math.abs(a0 - (geomLen - expSt)) <= 100 && Math.abs(a1 - (geomLen - expEd)) <= 100;
                checkedCount++;
                if (reversed && !same) reversedCount++;
                if (!same) {
                    posMsgs.push({ reversed: reversed && !same, message: `${name}: 500m 구간 ${piece.sectSt.toFixed(1)}~${piece.sectEd.toFixed(1)}km의 선이 구간 선 위 ${km(a0)}~${km(a1)} 지점에 놓여 있습니다${reversed ? '(방향이 반대)' : ''}.` });
                }
            }
        }
        // 모든 조각이 구간 선과 반대 방향이면 조각마다 알리지 않고 "구간 선의 시점·종점이 반대"로 한 줄만 알린다.
        if (checkedCount >= 2 && reversedCount === checkedCount) {
            const first = secs[0]; const last = secs[secs.length - 1];
            sectorPosition.push({ section: name, message: `${name}: 구간 선의 시점·종점이 500m 구간 선과 반대입니다 — 500m 선의 ${first.sectSt.toFixed(1)}km 쪽이 구간 선에서는 끝(${km(geomLen)}) 쪽이고 ${last.sectEd.toFixed(1)}km 쪽이 시작입니다. 구간 선을 반대로 그렸거나 500m 선의 km 순서가 거꾸로입니다(지도 마우스 km 표시가 거꾸로 나옵니다).` });
        } else {
            posMsgs.forEach((m) => sectorPosition.push({ section: name, message: m.message }));
        }
        // 2-2) 500m 조각이 km 순서대로 끝→시작으로 이어지는가, 그리고 구간 선의 양 끝이 그 이음 선의 양 끝과 맞는가
        if (secs.length >= 2) {
            const ends = secs.map((r) => { const cs = partsOf(r.geom).flat(); return cs.length >= 2 ? { a: cs[0], b: cs[cs.length - 1] } : null; });
            if (ends.every(Boolean)) {
                const JOIN = 30;
                let fwd = 0; let rev = 0; let gapMax = 0; const loose = [];
                for (let i = 1; i < secs.length; i++) {
                    const p = ends[i - 1]; const q = ends[i];
                    const f = hav(p.b, q.a); const r = hav(p.a, q.b);
                    if (f <= JOIN) fwd++;
                    else if (r <= JOIN) rev++;
                    else { loose.push(i); gapMax = Math.max(gapMax, Math.min(f, r, hav(p.a, q.a), hav(p.b, q.b))); }
                }
                const pairs = secs.length - 1;
                if (rev === pairs) {
                    sectorPosition.push({ section: name, message: `${name}: 500m 구간 선이 km가 커지는 방향과 반대로 그려져 있습니다(${secs[0].sectSt.toFixed(1)}~${secs[0].sectEd.toFixed(1)}km 선이 ${secs[0].sectEd.toFixed(1)}km 쪽에서 시작) — 조각마다 선 방향이 뒤집혀 km 계산이 어긋날 수 있습니다.` });
                } else if (loose.length || (fwd && rev)) {
                    const what = loose.length && gapMax > JOIN ? `${loose.map((i) => `${secs[i - 1].sectSt.toFixed(1)}→${secs[i].sectSt.toFixed(1)}km`).slice(0, 4).join(', ')} 사이가 이어지지 않습니다(가장 가까운 끝이 ${Math.round(gapMax)}m 떨어짐)` : `${loose.length ? loose.map((i) => `${secs[i - 1].sectSt.toFixed(1)}→${secs[i].sectSt.toFixed(1)}km`).slice(0, 4).join(', ') + ' 사이에서 ' : ''}일부 조각만 선 방향이 반대입니다`;
                    sectorPosition.push({ section: name, message: `${name}: 500m 구간 선이 km 순서대로 이어지지 않습니다 — ${what}. 조각의 순서·방향이 바뀌었는지 확인하세요.` });
                }
                if (fwd === pairs || rev === pairs) {
                    const first = fwd === pairs ? ends[0].a : ends[0].b; const last = fwd === pairs ? ends[pairs].b : ends[pairs].a;
                    const sPts = partsOf(s.geom).flat(); const S = sPts[0]; const T = sPts[sPts.length - 1];
                    if (S && T && sPts.length >= 2) {
                        const TOL = 50;
                        const ok = (hav(S, first) <= TOL && hav(T, last) <= TOL) || (hav(S, last) <= TOL && hav(T, first) <= TOL);
                        if (!ok) {
                            const near = (P) => Math.round(Math.min(hav(P, first), hav(P, last)));
                            sectorPosition.push({ section: name, message: `${name}: 구간 선의 시작점·끝점이 500m 구간 선 전체(${secs[0].sectSt.toFixed(1)}~${secs[pairs].sectEd.toFixed(1)}km)의 양 끝과 맞지 않습니다(시작점 ${near(S)}m, 끝점 ${near(T)}m 떨어짐) — 구간 선의 시작 위치나 점 순서를 확인하세요.` });
                        }
                    }
                }
            }
        }
        // 3) 500m 선 합계·시점 목록
        const sum = secs.reduce((a, r) => a + (Number(r.sectLen) || (r.sectEd - r.sectSt)), 0) * 1000;
        if (s.lengthM > 0 && Math.abs(sum - s.lengthM) > Math.max(20, s.lengthM * 0.01)) {
            completeness.push({ section: name, message: `${name}: 구간 연장 ${Math.round(s.lengthM)}m인데 500m 구간 선은 ${secs.length}조각, 합계 ${Math.round(sum)}m입니다.` });
        }
        const starts = secs.map((r) => Math.round(r.sectSt * 1000));
        const dup = starts.filter((v, i) => starts.indexOf(v) !== i);
        const missing = [];
        for (let m = 0; m <= Math.max(...starts); m += 500) if (!starts.includes(m)) missing.push(m / 1000);
        if (dup.length) completeness.push({ section: name, message: `${name}: 500m 구간 시점이 겹칩니다(${[...new Set(dup)].map((v) => v / 1000).join(', ')}km).` });
        if (missing.length) completeness.push({ section: name, message: `${name}: 500m 구간 선이 빠진 곳이 있습니다(시점 ${missing.join(', ')}km).` });
    }

    // 3) 평면도·용지도·매설물도 조각이 500m 선과 같은가 + 4) 도면 위치
    const bySectDrawings = new Map();
    for (const d of drawings || []) {
        const st = parseStationFilename(d.name, null);
        if (!st) continue;
        const k = sectKey(d.routeNo, d.sect);
        if (!bySectDrawings.has(k)) bySectDrawings.set(k, []);
        bySectDrawings.get(k).push({ ...d, st });
    }
    const sectionByKey = new Map(sections.map((s) => [sectKey(s.routeNo, s.sect), s]));
    if (bySectDrawings.size) {
        for (const s of sections) {
            const k = sectKey(s.routeNo, s.sect);
            const secs = sectorsBySect.get(k) || [];
            const mine = bySectDrawings.get(k) || [];
            const name = label(s);
            if (!mine.length) { completeness.push({ section: name, message: `${name}: 이번 납품에 500m 구간 도면(평면도·용지도·매설물도)이 이 구간 것으로 연결되지 않습니다.` }); continue; }
            const sectorStarts = new Set(secs.map((r) => Math.round(r.sectSt * 1000) / 1000));
            for (const v of ['P', 'Y', 'U']) {
                const kinds = mine.filter((d) => d.st.segVariant === v);
                const label2 = { P: '평면도', Y: '용지도', U: '매설물도' }[v];
                if (!kinds.length) { completeness.push({ section: name, message: `${name}: ${label2}(500_${v})가 없습니다.` }); continue; }
                const starts = new Set(kinds.map((d) => d.st.segStartKm));
                if (secs.length) {
                    const lack = [...sectorStarts].filter((x) => !starts.has(x)).sort((a, b) => a - b);
                    const extra = [...starts].filter((x) => !sectorStarts.has(x)).sort((a, b) => a - b);
                    if (lack.length) completeness.push({ section: name, message: `${name}: ${label2}가 500m 구간 선보다 적습니다(없는 시점 ${lack.slice(0, 8).join(', ')}${lack.length > 8 ? ' 외' : ''}km).` });
                    if (extra.length) completeness.push({ section: name, message: `${name}: ${label2}에 500m 구간 선이 없는 시점이 있습니다(${extra.slice(0, 8).join(', ')}km).` });
                }
            }
        }
    }

    // 4) 도면 위치
    const fit = { checked: 0, ok: 0, bad: [], noSector: 0, noCenterline: 0, elsewhere: [], short: [] };
    const lineOf = (routeNo, sect, startKm) => {
        const secs = sectorsBySect.get(sectKey(routeNo, sect)) || [];
        const hit = secs.find((r) => Math.abs(r.sectSt - startKm) < 0.0005);
        return hit ? partsOf(hit.geom).flat() : null;
    };
    let count = 0;
    for (const [k, list] of bySectDrawings) {
        for (const d of list) {
            if (count++ >= maxDrawings) break;
            const line = lineOf(d.routeNo, d.sect, d.st.segStartKm);
            if (!line) { fit.noSector++; continue; }
            let cl = null;
            try { cl = readSheetCenterline(d.path); } catch (e) { cl = null; }
            if (!cl) { fit.noCenterline++; continue; }
            fit.checked++;
            const r = fitCenterlineToLonLat(cl, line);
            const s = sectionByKey.get(k);
            const entry = { name: d.name, section: s ? label(s) : k, rms: r ? Math.round(r.rms * 10) / 10 : null, scale: r ? Math.round(r.scale * 1000) / 1000 : null };
            // 맞춤은 모양만 보므로(곧은 500m 조각끼리는 위치가 달라도 25m 안에 맞는다) 같은 노선의 다른 구간 선과도 견준다 —
            // 다른 구간이 6m 이내로 맞고 붙은 구간보다 오차가 절반 이하이면 도면이 다른 구간 것으로 본다.
            let other = null;
            for (const [k2] of sectorsBySect) {
                if (k2 === k || k2.split('|')[0] !== k.split('|')[0]) continue;
                const l2 = lineOf(d.routeNo, k2.split('|')[1], d.st.segStartKm);
                if (!l2) continue;
                const r2 = fitCenterlineToLonLat(cl, l2);
                if (r2 && r2.ok && r2.rms <= 6 && (!other || r2.rms < other.rms)) other = { sect: k2.split('|')[1], rms: r2.rms };
            }
            const own = r && r.ok ? r.rms : Infinity;
            if (other && other.rms * 2 <= own) { entry.elsewhere = other.sect; fit.elsewhere.push(entry); continue; }
            if (r && r.ok) { fit.ok++; if (r.partial) fit.short.push({ ...entry, shortM: r.shortM }); continue; }
            entry.kind = r && r.rms <= 5 ? 'scale' : 'position'; // 모양은 맞는데 크기만 다른 도면 / 위치(모양)가 안 맞는 도면
            fit.bad.push(entry);
        }
    }
    return { sectionLine, sectorPosition, completeness, drawingFit: fit };
}

module.exports = { checkDelivery, retraceRatio, lineLength };
