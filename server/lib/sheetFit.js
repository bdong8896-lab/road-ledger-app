// 500m 구간 도면(평면도 등)을 서버의 같은 500m 구간 선(road_sectors)에 맞춰 보는 계산 — 도면 안의 도로 중심선을 구간 선에 겹치는
// 위치·회전·배율을 구해, 오차가 작으면 "이 도면은 그 구간의 것"으로 볼 수 있다.
// 화면의 도면 겹쳐 보기(public/cad-viewer.js의 fitSheetToWorld·findSheetCenterline)와 같은 계산이다. 화면 쪽을 고치면 여기도 같이 고친다.
// (도면 파일명에는 구간이 2자리뿐이라 001/101을 구분하지 못할 때, 도면의 실제 위치로 구간을 가려내는 데 쓴다 — looseDrawingGeom.js)
const fs = require('fs');
const path = require('path');
const proj4 = require('proj4');

proj4.defs('EPSG:5186', '+proj=tmerc +lat_0=38 +lon_0=127 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +units=m +no_defs');

let DxfParser = null;
function dxfParser() {
    if (!DxfParser) DxfParser = require(path.join(__dirname, '..', '..', 'public', 'vendor', 'dxf-parser.js'));
    return new DxfParser();
}

function resamplePolyline(pts, n) {
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    const total = cum[cum.length - 1];
    if (!(total > 0)) return null;
    const out = [];
    let j = 1;
    for (let k = 0; k < n; k++) {
        const d = (total * k) / (n - 1);
        while (j < pts.length - 1 && cum[j] < d) j++;
        const seg = cum[j] - cum[j - 1] || 1;
        const t = Math.min(1, Math.max(0, (d - cum[j - 1]) / seg));
        out.push([pts[j - 1][0] + (pts[j][0] - pts[j - 1][0]) * t, pts[j - 1][1] + (pts[j][1] - pts[j - 1][1]) * t]);
    }
    return { pts: out, length: total };
}

function fitSimilarity(A, B) {
    const n = A.length;
    let ax = 0, ay = 0, bx = 0, by = 0;
    for (let i = 0; i < n; i++) { ax += A[i][0]; ay += A[i][1]; bx += B[i][0]; by += B[i][1]; }
    ax /= n; ay /= n; bx /= n; by /= n;
    let sxx = 0, sxy = 0, saa = 0;
    for (let i = 0; i < n; i++) {
        const x = A[i][0] - ax, y = A[i][1] - ay, u = B[i][0] - bx, v = B[i][1] - by;
        sxx += x * u + y * v; sxy += x * v - y * u; saa += x * x + y * y;
    }
    const theta = Math.atan2(sxy, sxx);
    const c = Math.cos(theta), sn = Math.sin(theta);
    const s = (sxx * c + sxy * sn) / (saa || 1);
    const tx = bx - s * (c * ax - sn * ay);
    const ty = by - s * (sn * ax + c * ay);
    let err = 0;
    for (let i = 0; i < n; i++) {
        const px = s * (c * A[i][0] - sn * A[i][1]) + tx, py = s * (sn * A[i][0] + c * A[i][1]) + ty;
        err += (px - B[i][0]) ** 2 + (py - B[i][1]) ** 2;
    }
    return { s, rms: Math.sqrt(err / n) };
}

function fitSheetToWorld(sheetLine, worldLine) {
    const a = resamplePolyline(sheetLine, 120);
    const b = resamplePolyline(worldLine, 120);
    if (!a || !b) return null;
    const f1 = fitSimilarity(a.pts, b.pts);
    const f2 = fitSimilarity(a.pts, b.pts.slice().reverse());
    const best = f1.rms <= f2.rms ? f1 : f2;
    return { ...best, sheetLength: a.length, worldLength: b.length };
}

// 도면 중심선이 구간 선보다 짧게 그려진 도면(양 끝이 잘림)의 부분 맞춤: 배율은 1(도면 단위가 m)로 고정하고 회전·이동만 구해,
// 도면 중심선이 구간 선의 어느 부분에 놓이는지 선을 따라 밀어 가며 가장 잘 맞는 자리를 찾는다. 반환은 fitSheetToWorld와 같은 모양(+ partial, offsetM).
// 억지로 길이를 늘려 맞추는 것(배율 1.1 등)보다 위치가 정확하고, 어느 쪽이 얼마나 짧은지도 알 수 있다.
function fitSheetPartial(sheetLine, worldLine) {
    const N = 60;
    const a = resamplePolyline(sheetLine, N);
    if (!a) return null;
    const step = a.length / (N - 1);
    let wl = 0;
    for (let i = 1; i < worldLine.length; i++) wl += Math.hypot(worldLine[i][0] - worldLine[i - 1][0], worldLine[i][1] - worldLine[i - 1][1]);
    const M = Math.round(wl / step) + 1;
    if (M <= N) return null;
    const w = resamplePolyline(worldLine, M);
    if (!w) return null;
    const rotOnly = (A, B) => {
        let ax = 0, ay = 0, bx = 0, by = 0;
        for (let i = 0; i < A.length; i++) { ax += A[i][0]; ay += A[i][1]; bx += B[i][0]; by += B[i][1]; }
        ax /= A.length; ay /= A.length; bx /= A.length; by /= A.length;
        let sxx = 0, sxy = 0;
        for (let i = 0; i < A.length; i++) { const x = A[i][0] - ax, y = A[i][1] - ay, u = B[i][0] - bx, v = B[i][1] - by; sxx += x * u + y * v; sxy += x * v - y * u; }
        const th = Math.atan2(sxy, sxx), c = Math.cos(th), sn = Math.sin(th);
        const tx = bx - (c * ax - sn * ay), ty = by - (sn * ax + c * ay);
        let err = 0;
        for (let i = 0; i < A.length; i++) { const px = c * A[i][0] - sn * A[i][1] + tx, py = sn * A[i][0] + c * A[i][1] + ty; err += (px - B[i][0]) ** 2 + (py - B[i][1]) ** 2; }
        return { s: 1, cos: c, sin: sn, tx, ty, rms: Math.sqrt(err / A.length) };
    };
    let best = null;
    for (const rev of [false, true]) {
        const W = rev ? w.pts.slice().reverse() : w.pts;
        for (let off = 0; off + N <= W.length; off++) {
            const f = rotOnly(a.pts, W.slice(off, off + N));
            if (!best || f.rms < best.rms) best = { ...f, offsetStepM: off * (w.length / (M - 1)), rev };
        }
    }
    if (!best) return null;
    return { ...best, sheetLength: a.length, worldLength: w.length, partial: true };
}

// 같은 선을 갔다가 되돌아오는 폴리선(시작점=끝점, 길이는 두 배 — 매설물도에서 확인)은 한 번만 간 것으로 줄인다.
// 그대로 두면 이어 붙이는 과정에서 중심선이 두 배로 길어져 구간 선에 맞지 않는다.
function collapseOutAndBack(pts) {
    let len = 0;
    for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    const first = pts[0];
    const last = pts[pts.length - 1];
    if (len < 20 || Math.hypot(last[0] - first[0], last[1] - first[1]) > len * 0.02) return pts;
    let far = 0; let farD = 0;
    for (let i = 0; i < pts.length; i++) {
        const d = Math.hypot(pts[i][0] - first[0], pts[i][1] - first[1]);
        if (d > farD) { farD = d; far = i; }
    }
    return far > 0 ? pts.slice(0, far + 1) : pts;
}

// 도면의 도로 중심선: 레이어 이름에 CNTL이 들어 있고 선 길이 합이 가장 긴 레이어의 폴리선들을 끝점이 맞닿는 대로 이어 붙인다.
function findSheetCenterline(entities) {
    const byLayer = new Map();
    for (const e of entities) {
        if (!/CNTL/i.test(e.layer || '') || (e.type !== 'LWPOLYLINE' && e.type !== 'POLYLINE') || !e.vertices || e.vertices.length < 2) continue;
        const pts = collapseOutAndBack(e.vertices.map((v) => [v.x, v.y]));
        let len = 0;
        for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
        if (!byLayer.has(e.layer)) byLayer.set(e.layer, { total: 0, pieces: [] });
        const g = byLayer.get(e.layer);
        g.total += len; g.pieces.push({ pts, len });
    }
    let bestLayer = null;
    for (const [layer, g] of byLayer) if (!bestLayer || g.total > byLayer.get(bestLayer).total) bestLayer = layer;
    if (!bestLayer) return null;
    const seen = new Set();
    const pieces = byLayer.get(bestLayer).pieces.slice().sort((x, y) => y.len - x.len).filter((pc) => {
        const f = pc.pts[0]; const l = pc.pts[pc.pts.length - 1];
        const k1 = [f[0].toFixed(1), f[1].toFixed(1), l[0].toFixed(1), l[1].toFixed(1), pc.pts.length].join(',');
        const k2 = [l[0].toFixed(1), l[1].toFixed(1), f[0].toFixed(1), f[1].toFixed(1), pc.pts.length].join(',');
        if (seen.has(k1) || seen.has(k2)) return false;
        seen.add(k1);
        return true;
    });
    let chain = pieces.shift().pts.slice();
    const near = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]) <= 1.0;
    for (let grew = true; grew && pieces.length;) {
        grew = false;
        for (let i = 0; i < pieces.length; i++) {
            const p = pieces[i].pts;
            const head = chain[0]; const tail = chain[chain.length - 1];
            if ((near(head, p[0]) && near(tail, p[p.length - 1])) || (near(head, p[p.length - 1]) && near(tail, p[0]))) { pieces.splice(i, 1); grew = true; break; }
            if (near(tail, p[0])) chain = chain.concat(p.slice(1));
            else if (near(tail, p[p.length - 1])) chain = chain.concat(p.slice(0, -1).reverse());
            else if (near(head, p[p.length - 1])) chain = p.slice(0, -1).concat(chain);
            else if (near(head, p[0])) chain = p.slice(1).reverse().concat(chain);
            else continue;
            pieces.splice(i, 1); grew = true; break;
        }
    }
    let total = 0;
    for (let i = 1; i < chain.length; i++) total += Math.hypot(chain[i][0] - chain[i - 1][0], chain[i][1] - chain[i - 1][1]);
    return total >= 20 ? { pts: chain, len: total, layer: bestLayer } : null;
}

// 화면과 같은 인정 기준: 오차 25m 안, 배율 1±5%(오차가 5m 안이면 ±10%), 선 길이 차이 15% 안.
function fitAccepted(fit) {
    if (!fit) return false;
    const scaleOk = Math.abs(fit.s - 1) < 0.05 || (fit.rms < 5 && Math.abs(fit.s - 1) < 0.1);
    return fit.rms < 25 && scaleOk && Math.abs(fit.sheetLength / fit.worldLength - 1) < 0.15;
}

// DXF 파일의 중심선을 읽는다(같은 파일을 여러 후보와 맞춰 보므로 한 번만). 못 찾으면 null.
function readSheetCenterline(dxfPath) {
    const text = fs.readFileSync(dxfPath).toString('latin1'); // 레이어 이름(CNTL)은 영문이라 인코딩과 상관없다
    const dxf = dxfParser().parseSync(text);
    return findSheetCenterline(dxf.entities || []);
}

// 중심선(도면 좌표)을 구간 선(경위도 [lon,lat] 점 배열)에 맞춰 본다. 반환: { rms, ok }. 맞출 수 없으면 null.
function fitCenterlineToLonLat(centerline, lonLatPts) {
    if (!centerline || !lonLatPts || lonLatPts.length < 2) return null;
    const world = lonLatPts.map((c) => proj4('EPSG:4326', 'EPSG:5186', c));
    const fit = fitSheetToWorld(centerline.pts, world);
    if (!fit) return null;
    const ok = fitAccepted(fit);
    // 화면(지도 겹쳐 보기)과 같이: 도면 중심선이 구간 선보다 5~25% 짧게 그려진 도면은 배율 1 고정 부분 맞춤으로 다시 본다.
    if (!ok) {
        const ratio = fit.sheetLength / fit.worldLength;
        if (ratio < 0.95 && ratio > 0.75) {
            const part = fitSheetPartial(centerline.pts, world);
            if (part && part.rms < 5) return { rms: part.rms, scale: 1, ok: true, partial: true, shortM: Math.round(part.worldLength - part.sheetLength) };
        }
    }
    return { rms: fit.rms, scale: fit.s, ok };
}

module.exports = { readSheetCenterline, fitCenterlineToLonLat, fitAccepted, findSheetCenterline, fitSheetToWorld };
