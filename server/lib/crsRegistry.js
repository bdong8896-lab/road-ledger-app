// .prj(WKT) 텍스트에서 좌표계를 판별하고 EPSG:4326으로 재투영한다. 벤더가
// 첨부하는 체크리스트 문서의 좌표계 표기(예: "UTM-K")는 신뢰하지 않고, 매
// 레이어 파일마다 실제 .prj를 직접 읽어 판별한다 — 실제로 "UTM-K"라고 적힌
// 문서와 달리 첨부된 .prj가 EPSG:3857(Web Mercator)인 사례를 확인했다.
const proj4 = require('proj4');

// 알려진 한국 좌표계 정의. WKT 텍스트의 특징적인 문자열로 매칭한다.
const CRS_REGISTRY = [
    {
        epsg: 'EPSG:3857',
        label: 'Web Mercator (Auxiliary Sphere)',
        test: /Web_Mercator/i,
        def: '+proj=merc +a=6378137 +b=6378137 +lat_ts=0 +lon_0=0 +x_0=0 +y_0=0 +k=1 +units=m +nadgrids=@null +wktext +no_defs',
    },
    {
        epsg: 'EPSG:5179',
        label: 'Korea 2000 / Unified CS (UTM-K)',
        test: /(GRS_1980|GRS80).*?(Korea|Katech|Unified)/is,
        def: '+proj=tmerc +lat_0=38 +lon_0=127.5 +k=0.9996 +x_0=1000000 +y_0=2000000 +ellps=GRS80 +units=m +no_defs',
    },
    {
        epsg: 'EPSG:5174',
        label: 'Korean 1985 / Modified Central Belt (Bessel)',
        test: /Bessel.*?(Korea|Central)/is,
        def: '+proj=tmerc +lat_0=38 +lon_0=127 +k=1 +x_0=200000 +y_0=500000 +ellps=bessel +towgs84=-115.80,474.99,674.11,1.16,-2.31,-1.63,6.43 +units=m +no_defs',
    },
    {
        epsg: 'EPSG:4326',
        label: 'WGS84 경위도',
        test: /GCS_WGS_1984|WGS_1984(?!.*Mercator)/i,
        def: '+proj=longlat +datum=WGS84 +no_defs',
    },
];

// Korea 2000(GRS80) 횡메르카토르 계열 — 이름 문자열이 아니라 투영 파라미터(중앙자오선·
// 원점 가산값·축척)로 구별한다. 예전엔 위 정규식 하나("GRS_1980 뒤에 Korea")로 5179를
// 판별했는데, 표준 ESRI .prj는 "Korea_2000..." 이름이 GRS_1980보다 앞에 오기 때문에
// 정상적인 5179 파일조차 "인식할 수 없는 좌표계"가 되어 지오메트리가 버려졌고, 국내에서
// 흔한 중부원점(5186) 등은 아예 구별할 수 없었다(2026-10 확인).
const KOREA_2000_TM = [
    { epsg: 'EPSG:5179', label: 'Korea 2000 / Unified CS (UTM-K)', lon0: 127.5, k: 0.9996, x0: 1000000, y0: 2000000 },
    { epsg: 'EPSG:5185', label: 'Korea 2000 / West Belt 2010 (서부원점)', lon0: 125, k: 1, x0: 200000, y0: 600000 },
    { epsg: 'EPSG:5186', label: 'Korea 2000 / Central Belt 2010 (중부원점)', lon0: 127, k: 1, x0: 200000, y0: 600000 },
    { epsg: 'EPSG:5187', label: 'Korea 2000 / East Belt 2010 (동부원점)', lon0: 129, k: 1, x0: 200000, y0: 600000 },
    { epsg: 'EPSG:5188', label: 'Korea 2000 / East Sea Belt 2010 (동해원점)', lon0: 131, k: 1, x0: 200000, y0: 600000 },
    { epsg: 'EPSG:5180', label: 'Korea 2000 / West Belt (서부원점)', lon0: 125, k: 1, x0: 200000, y0: 500000 },
    { epsg: 'EPSG:5181', label: 'Korea 2000 / Central Belt (중부원점)', lon0: 127, k: 1, x0: 200000, y0: 500000 },
    { epsg: 'EPSG:5183', label: 'Korea 2000 / East Belt (동부원점)', lon0: 129, k: 1, x0: 200000, y0: 500000 },
    { epsg: 'EPSG:5184', label: 'Korea 2000 / East Sea Belt (동해원점)', lon0: 131, k: 1, x0: 200000, y0: 500000 },
];

for (const entry of CRS_REGISTRY) {
    proj4.defs(entry.epsg, entry.def);
}
for (const e of KOREA_2000_TM) {
    proj4.defs(e.epsg, `+proj=tmerc +lat_0=38 +lon_0=${e.lon0} +k=${e.k} +x_0=${e.x0} +y_0=${e.y0} +ellps=GRS80 +units=m +no_defs`);
}

// KRRIS(국가 도로대장 검수) 제출 기준 좌표계 — 도로대장 작성지침에 명시(EPSG:5179).
const KRRIS_REQUIRED_EPSG = 'EPSG:5179';

// WKT의 PARAMETER["이름",값] 목록 → { 소문자이름: 숫자 } (ESRI/OGC 표기 모두 같은 이름).
function wktParams(wkt) {
    const out = {};
    for (const m of wkt.matchAll(/PARAMETER\s*\[\s*"([^"]+)"\s*,\s*(-?[\d.]+(?:[eE][-+]?\d+)?)\s*\]/g)) {
        out[m[1].toLowerCase()] = Number(m[2]);
    }
    return out;
}

const near = (a, b) => Number.isFinite(a) && Math.abs(a - b) < 1e-6 * Math.max(1, Math.abs(b));

function detectKorea2000Tm(wkt) {
    if (!/Transverse_Mercator/i.test(wkt) || !/GRS[_ ]?1980|GRS80|Korea_2000|Korean_Datum_2000/i.test(wkt)) return null;
    const p = wktParams(wkt);
    const k = p.scale_factor !== undefined ? p.scale_factor : 1;
    const lat0 = p.latitude_of_origin !== undefined ? p.latitude_of_origin : 38;
    return KOREA_2000_TM.find((e) =>
        near(p.central_meridian, e.lon0) && near(p.false_easting, e.x0) && near(p.false_northing, e.y0) &&
        near(k, e.k) && near(lat0, 38)) || null;
}

// .prj WKT 텍스트 → { matched, epsg, label } 판별. 순서: Web Mercator(내부에 GCS_WGS_1984가
// 들어 있어 WGS84보다 먼저) → Korea 2000 횡메르카토르(파라미터 대조) → 나머지 이름 정규식.
function detectCrs(wktText) {
    const wkt = String(wktText || '');
    if (CRS_REGISTRY[0].test.test(wkt)) {
        return { matched: true, epsg: CRS_REGISTRY[0].epsg, label: CRS_REGISTRY[0].label };
    }
    const tm = detectKorea2000Tm(wkt);
    if (tm) return { matched: true, epsg: tm.epsg, label: tm.label };
    for (const entry of CRS_REGISTRY.slice(1)) {
        // 5179는 위 파라미터 대조로만 판별한다(이 정규식은 다른 Korea 2000 좌표계도 5179로
        // 오인할 수 있어 이제 쓰지 않음).
        if (entry.epsg === 'EPSG:5179') continue;
        if (entry.test.test(wkt)) {
            return { matched: true, epsg: entry.epsg, label: entry.label };
        }
    }
    return { matched: false, epsg: null, label: null };
}

// ---- 좌표값 위치 검사 --------------------------------------------------------------------------
// .prj는 "이 파일은 5179"라는 선언일 뿐이라, 다른 좌표계(예: 중부원점 5186) 값을 가진 파일에 .prj만
// 5179로 붙여도 그대로 통과했다(좌표계 정의만 바꾸고 변환은 안 한 경우). 그러면 변환 결과가 엉뚱한 곳
// (수백~천여 km 밖)으로 가서 지도에도 안 보이고 KRRIS에서도 반려된다. 그래서 파일 안의 실제 좌표값이
// 선언한 좌표계로 읽었을 때 그 시군구 안에 들어오는지 확인하고, 안 들어오면 어느 좌표계 값인지 추정한다.
let SIGUNGU_EXTENTS = {};
try { SIGUNGU_EXTENTS = require('./sigunguExtents.json'); } catch (e) { /* 파일이 없으면 한국 전체 범위로만 검사 */ }
const KOREA_BOX = [124.0, 32.5, 132.0, 39.0]; // [경도최소, 위도최소, 경도최대, 위도최대] — 남한 전체(여유 포함)
// 추정 후보(앞쪽이 우선). 5181은 5186과 y원점만 다른 구(舊) 좌표계, 5174는 Bessel 계열이라 서로 수백 m 차이로 겹칠 수 있다.
const POSITION_CANDIDATES = ['EPSG:5179', 'EPSG:5186', 'EPSG:5185', 'EPSG:5187', 'EPSG:5181', 'EPSG:5174', 'EPSG:3857', 'EPSG:4326'];

function labelOfEpsg(epsg) {
    const r = CRS_REGISTRY.find((e) => e.epsg === epsg) || KOREA_2000_TM.find((e) => e.epsg === epsg);
    return r ? r.label : epsg;
}

// 시군구 코드(관리기관 5자리) → 그 시군구의 [경도최소, 위도최소, 경도최대, 위도최대](약 3km 여유). 모르면 null.
function sigunguBox4326(code) {
    const e = code && SIGUNGU_EXTENTS[String(code)];
    if (!e || !Array.isArray(e.extent)) return null;
    const inv = (x, y) => [(x / 6378137) * 180 / Math.PI, Math.atan(Math.sinh(y / 6378137)) * 180 / Math.PI];
    const a = inv(e.extent[0], e.extent[1]);
    const b = inv(e.extent[2], e.extent[3]);
    const m = 0.03;
    return [a[0] - m, a[1] - m, b[0] + m, b[1] + m];
}

function lonLatOf(epsg, x, y) {
    try {
        const [lon, lat] = proj4(epsg, 'EPSG:4326', [x, y]);
        return Number.isFinite(lon) && Number.isFinite(lat) ? [lon, lat] : null;
    } catch (err) { return null; }
}
const inBox = (p, box) => !!p && p[0] >= box[0] && p[0] <= box[2] && p[1] >= box[1] && p[1] <= box[3];

// 좌표값 위치 검사. bbox = SHP 파일 전체 범위 [xmin, ymin, xmax, ymax](파일에 적힌 원래 좌표값),
// declaredEpsg = .prj가 선언한 좌표계, sigunguCode = 관리기관 코드(없으면 남한 전체로 검사).
// 반환: { ok:true } 또는 { ok:false, actualEpsg(추정, 없으면 null), actualLabel, ambiguous, scope }
function checkCoordinatePosition(bbox, declaredEpsg, sigunguCode) {
    if (!bbox || bbox.some((v) => !Number.isFinite(v))) return { ok: true, skipped: true };
    const [x0, y0, x1, y1] = bbox;
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    const sg = sigunguBox4326(sigunguCode);
    const box = sg || KOREA_BOX;
    const scope = sg ? 'sigungu' : 'korea';
    if (inBox(lonLatOf(declaredEpsg, cx, cy), box)) return { ok: true, scope };
    const hits = POSITION_CANDIDATES.filter((c) => c !== declaredEpsg && inBox(lonLatOf(c, cx, cy), box));
    return {
        ok: false, scope,
        actualEpsg: hits[0] || null,
        actualLabel: hits[0] ? labelOfEpsg(hits[0]) : null,
        ambiguous: hits.length > 1, // 여러 좌표계가 같은 시군구에 들어오면 우선순위가 높은 것을 고른다
    };
}

// SHP 파일 맨 앞 머리(100바이트)에 적힌 전체 범위 [xmin, ymin, xmax, ymax]. 비어 있으면 null.
function shpHeaderBbox(buf) {
    if (!buf || buf.length < 100) return null;
    const b = [36, 44, 52, 60].map((o) => buf.readDoubleLE(o));
    if (b.some((v) => !Number.isFinite(v)) || (b[0] === 0 && b[1] === 0 && b[2] === 0 && b[3] === 0)) return null;
    return b;
}

// GeoJSON 좌표 배열(재귀적으로 [x,y] 또는 [x,y,z] 리스트)을 EPSG:4326으로
// 변환한다. Z값은 버린다(이 앱은 지금까지 2D 지오메트리만 다뤄왔음).
function reprojectCoords(coords, sourceEpsg) {
    if (typeof coords[0] === 'number') {
        const [x, y] = proj4(sourceEpsg, 'EPSG:4326', [coords[0], coords[1]]);
        return [Number(x.toFixed(7)), Number(y.toFixed(7))];
    }
    return coords.map((c) => reprojectCoords(c, sourceEpsg));
}

// GeoJSON 지오메트리 객체({type, coordinates}) 전체를 재투영한다.
function reprojectGeometry(geometry, sourceEpsg) {
    if (!geometry || sourceEpsg === 'EPSG:4326') return geometry;
    return { type: geometry.type, coordinates: reprojectCoords(geometry.coordinates, sourceEpsg) };
}

// reprojectCoords/reprojectGeometry의 역방향(4326 -> targetEpsg). 노선 내보내기
// (SHP/DBF zip 다운로드)에서, DB엔 항상 4326으로 저장된 geom을 원본 납품
// 좌표계로 되돌리는 데 쓴다.
function reprojectCoordsFromWgs84(coords, targetEpsg) {
    if (typeof coords[0] === 'number') {
        const [x, y] = proj4('EPSG:4326', targetEpsg, [coords[0], coords[1]]);
        return [x, y];
    }
    return coords.map((c) => reprojectCoordsFromWgs84(c, targetEpsg));
}

function reprojectFromWgs84(geometry, targetEpsg) {
    if (!geometry || targetEpsg === 'EPSG:4326') return geometry;
    return { type: geometry.type, coordinates: reprojectCoordsFromWgs84(geometry.coordinates, targetEpsg) };
}

// 노선 내보내기(SHP/DBF zip)가 쓰는 고정 타깃 좌표계 — KRRIS 제출 기준인 EPSG:5179(UTM-K).
// 예전엔 장성군 실제 납품 .prj(EPSG:3857)에 맞췄는데, 그 형식 자체가 KRRIS에서 C-1(좌표계)
// 결함으로 지적되는 것이라 우리 내보내기로 만든 파일을 제출하면 같은 결함이 나왔다(2026-10 변경).
// WKT는 ArcGIS가 5179에 쓰는 표준 ESRI .prj 표기.
const EXPORT_TARGET_EPSG = KRRIS_REQUIRED_EPSG;
const EXPORT_PRJ_WKT = 'PROJCS["Korea_2000_Korea_Unified_Coordinate_System",GEOGCS["GCS_Korea_2000",DATUM["D_Korea_2000",SPHEROID["GRS_1980",6378137.0,298.257222101]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["False_Easting",1000000.0],PARAMETER["False_Northing",2000000.0],PARAMETER["Central_Meridian",127.5],PARAMETER["Scale_Factor",0.9996],PARAMETER["Latitude_Of_Origin",38.0],UNIT["Meter",1.0]]';

module.exports = {
    detectCrs, reprojectGeometry, reprojectFromWgs84, CRS_REGISTRY, checkCoordinatePosition, shpHeaderBbox,
    EXPORT_TARGET_EPSG, EXPORT_PRJ_WKT, KRRIS_REQUIRED_EPSG,
};
