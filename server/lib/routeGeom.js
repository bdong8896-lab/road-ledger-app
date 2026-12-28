// 선·점 도형 계산 도우미 — 서버의 데이터 점검(dataChecks.js)과 납품 검수(bulkImportParse.js, 검수 프로그램에도 들어감)가 같이 쓴다.
// DB·서버에 의존하지 않는 순수 계산만 둔다. 좌표는 모두 경위도(EPSG:4326).
function lineParts(geom) {
    if (!geom) return [];
    if (geom.type === 'LineString') return [geom.coordinates];
    if (geom.type === 'MultiLineString') return geom.coordinates;
    return [];
}

function buildRoute(geom) {
    const parts = lineParts(geom).filter((p) => p.length >= 2);
    if (!parts.length) return null;
    let lat0 = 0; let n = 0;
    for (const p of parts) for (const c of p) { lat0 += c[1]; n++; }
    lat0 /= n;
    const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
    const ky = 110574;
    const segs = [];
    let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
    for (const p of parts) {
        for (let i = 0; i < p.length; i++) {
            const x = p[i][0] * kx; const y = p[i][1] * ky;
            minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
            if (i > 0) segs.push([p[i - 1][0] * kx, p[i - 1][1] * ky, x, y]);
        }
    }
    return { kx, ky, segs, bbox: [minX, minY, maxX, maxY] };
}

function distToRoute(route, lon, lat, stopBelow) {
    const px = lon * route.kx; const py = lat * route.ky;
    let best = Infinity;
    for (const s of route.segs) {
        const dx = s[2] - s[0]; const dy = s[3] - s[1];
        const len2 = dx * dx + dy * dy;
        let t = len2 ? ((px - s[0]) * dx + (py - s[1]) * dy) / len2 : 0;
        t = Math.max(0, Math.min(1, t));
        const ex = s[0] + t * dx - px; const ey = s[1] + t * dy - py;
        const d2 = ex * ex + ey * ey;
        if (d2 < best) { best = d2; if (stopBelow && best < stopBelow * stopBelow) return Math.sqrt(best); }
    }
    return Math.sqrt(best);
}

// 시설물 하나를 대표하는 점들(점이면 그 점, 선/면이면 처음·끝·가운데 몇 개)
function samplePoints(geom) {
    if (!geom || !geom.coordinates) return [];
    let coords = geom.coordinates;
    switch (geom.type) {
        case 'Point': return [coords];
        case 'MultiPoint': return coords.slice(0, 3);
        case 'Polygon': coords = coords[0] || []; break;
        case 'MultiPolygon': coords = (coords[0] && coords[0][0]) || []; break;
        case 'MultiLineString': coords = coords.flat(); break;
        default: break;
    }
    if (!Array.isArray(coords) || !coords.length || typeof coords[0][0] !== 'number') return [];
    if (coords.length <= 5) return coords;
    const out = [];
    for (let i = 0; i < 5; i++) out.push(coords[Math.round((i * (coords.length - 1)) / 4)]);
    return out;
}

function geomLengthM(geom) {
    const parts = lineParts(geom);
    if (!parts.length) return null;
    const R = 6371008.8; const rad = (d) => (d * Math.PI) / 180;
    let total = 0;
    for (const p of parts) {
        for (let i = 1; i < p.length; i++) {
            const a = p[i - 1]; const b = p[i];
            const h = Math.sin(rad(b[1] - a[1]) / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(rad(b[0] - a[0]) / 2) ** 2;
            total += 2 * R * Math.asin(Math.sqrt(h));
        }
    }
    return total;
}

// 선(여러 조각이면 이어서)의 시작점에서 distM(m) 떨어진 점과 진행 방향. 선 전체 길이보다 멀면 null.
function pointAtDistance(geom, distM) {
    const parts = lineParts(geom).filter((p) => p.length >= 2);
    if (!parts.length || !(distM >= 0)) return null;
    const R = 6371008.8; const rad = (d) => (d * Math.PI) / 180;
    const seg = (a, b) => {
        const h = Math.sin(rad(b[1] - a[1]) / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(rad(b[0] - a[0]) / 2) ** 2;
        return 2 * R * Math.asin(Math.sqrt(h));
    };
    let left = distM;
    for (const p of parts) {
        for (let i = 1; i < p.length; i++) {
            const d = seg(p[i - 1], p[i]);
            if (left <= d || (i === p.length - 1 && p === parts[parts.length - 1] && left - d < 0.5)) {
                const t = d > 0 ? Math.min(1, left / d) : 0;
                return { lon: p[i - 1][0] + (p[i][0] - p[i - 1][0]) * t, lat: p[i - 1][1] + (p[i][1] - p[i - 1][1]) * t };
            }
            left -= d;
        }
    }
    return null;
}

// 위치가 "노선 위"가 아니라 면/구역이거나 노선 전체를 대표하는 레이어는 거리 점검에서 뺀다.
const OFF_ROUTE_SKIP = new Set([
    'gov_section', 'gov_realnth', 'gov_landuse', 'gov_road_area', 'gov_occupy_pg', 'gov_occupy_pl', 'gov_occupy_pt',
    'gov_detour_road', 'gov_pay_road', 'gov_interchange',
]);

module.exports = { lineParts, buildRoute, distToRoute, samplePoints, geomLengthM, pointAtDistance, OFF_ROUTE_SKIP };
