// 구간(road_sections) 전체를 읽어 만드는 큰 응답(노선 트리 /tree, 전체 선형 /all-geoms)의 서버 캐시.
//
// 이 두 응답은 로그인할 때, 트리를 다시 그릴 때, 사용자가 바뀔 때마다 구간의 선형(좌표)을 전부 DB에서 읽어 오고,
// 서버(Node)가 그 좌표를 하나씩 훑어 범위(bbox)를 구한 뒤 JSON으로 만들고 압축해서 보냈다 — 같은 내용을 사용자마다·접속마다 반복했다.
// Node는 한 프로세스(스레드 하나)라서 이 계산이 도는 동안 다른 사용자의 요청도 같이 기다린다.
// 그래서 완성된 응답(JSON 글자·압축본)을 기억해 두고, 구간이 바뀌었을 때만 다시 만든다.
//
//  · "구간이 바뀌었다"는 db.js가 알려 준다 — road_sections를 INSERT/UPDATE/DELETE하는 SQL이 지나가면 bump()를 부른다
//    (일괄등록·되돌리기·휴지통 복원·화면 저장 등 쓰는 곳이 여럿이라, 곳곳에 무효화 코드를 심지 않고 DB 입구 한 곳에서 잡는다).
//  · 서버 밖에서 SQL로 직접 고친 경우를 위해 TTL(5분)이 지나면 어차피 다시 만든다.
//  · 응답에 ETag(내용 해시)를 붙인다. 브라우저가 가진 것과 같으면 본문 없이 304만 보낸다 — 두 번째 접속부터는 전송도 없다.
//    ETag가 내용 해시라서 사용자(관할)가 달라도 내용이 같으면 같은 값이고, 다르면 다른 값이라 섞일 일이 없다.
const crypto = require('crypto');
const zlib = require('zlib');

const TTL_MS = 5 * 60 * 1000;
const MAX_ENTRIES = 40; // 관할(시군구)별 × 도로종류별 — 넘으면 오래된 것부터 버린다

let version = 0;
const entries = new Map();   // key -> { builtAt, json, etag, gz }
const building = new Map();  // `${version}|${key}` -> Promise<entry> (같은 것을 동시에 여러 번 만들지 않는다)

// 구간 데이터가 바뀌었다 — 기억해 둔 응답을 모두 버린다. (db.js가 호출)
function bump() {
    version++;
    entries.clear();
}

function acceptsGzip(req) {
    return /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
}

function gzipAsync(text) {
    return new Promise((resolve, reject) => zlib.gzip(text, { level: 6 }, (err, out) => (err ? reject(err) : resolve(out))));
}

// key의 응답을 돌려준다. 없거나 오래됐으면 build()로 만든다(객체를 돌려주면 JSON으로 바꿔 보관).
async function getCached(key, build) {
    const hit = entries.get(key);
    if (hit && Date.now() - hit.builtAt < TTL_MS) return hit;

    const buildKey = `${version}|${key}`; // 만드는 도중 bump()가 불렸다면 그 앞 버전의 작업에 합류하지 않는다
    let pending = building.get(buildKey);
    if (!pending) {
        const startedAt = version;
        pending = (async () => {
            const json = JSON.stringify(await build());
            const etag = `W/"${crypto.createHash('sha1').update(json).digest('base64').slice(0, 22)}-${json.length.toString(36)}"`;
            const gz = await gzipAsync(json);
            const entry = { builtAt: Date.now(), json, etag, gz };
            if (startedAt === version) { // 만드는 동안 구간이 바뀌었으면 보관하지 않는다(이번 응답에만 쓴다)
                if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value);
                entries.set(key, entry);
            }
            return entry;
        })().finally(() => building.delete(buildKey));
        building.set(buildKey, pending);
    }
    return pending;
}

// 기억해 둔 응답을 보낸다. 브라우저가 이미 같은 것을 가지고 있으면(If-None-Match) 본문 없이 304.
function send(req, res, entry) {
    res.setHeader('ETag', entry.etag);
    // 사용자별 내용이라 공용 캐시(프록시)에는 두지 않고(private), 브라우저는 쓰기 전에 매번 서버에 물어본다(no-cache → 같으면 304).
    res.setHeader('Cache-Control', 'private, no-cache');
    res.setHeader('Vary', 'Accept-Encoding');
    if (req.fresh) return res.status(304).end();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (acceptsGzip(req)) {
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Content-Length', entry.gz.length);
        return res.end(req.method === 'HEAD' ? undefined : entry.gz);
    }
    res.setHeader('Content-Length', Buffer.byteLength(entry.json));
    return res.end(req.method === 'HEAD' ? undefined : entry.json);
}

module.exports = { bump, getCached, send, TTL_MS };
