const { Pool } = require('pg');
const config = require('./config');
const sectionsCache = require('./lib/sectionsCache');

const pool = new Pool(config.db);

// 구간(road_sections)을 바꾸는 SQL이 지나가면 구간 응답 캐시(lib/sectionsCache.js)를 비운다.
// 구간을 쓰는 곳(화면 저장·삭제, 일괄등록, 등록 되돌리기, 휴지통 복원, 관리 콘솔)이 여럿이라 곳곳에 무효화 코드를 심으면
// 하나라도 빠뜨리는 순간 낡은 노선 트리가 보인다 — 모든 SQL이 거치는 이 입구에서 한 번에 잡는다.
//  · SQL이 "나가기 전"과 "끝난 뒤" 두 번 비운다 — 끝나기 전에 누가 다시 만든 캐시가 쓰기 전 내용을 담고 있을 수 있어서다.
//  · 트랜잭션 안의 쓰기는 COMMIT이 끝난 뒤에도 한 번 더 비운다(커밋 전에는 다른 연결에 새 값이 안 보이기 때문).
// road_sections_rdid_seq 같은 다른 이름은 걸리지 않는다(이름 바로 뒤가 글자·숫자·밑줄이 아닐 때만).
const SECTION_WRITE_RE = /\b(?:insert\s+into|update|delete\s+from|truncate(?:\s+table)?)\s+(?:only\s+)?(?:public\.)?"?road_sections"?(?![A-Za-z0-9_])/i;
const TX_BEGIN_RE = /^\s*(?:begin|start\s+transaction)\b/i;
const TX_END_RE = /^\s*(?:commit|end|rollback(?!\s+to\b))\b/i;
const TX_ROLLBACK_RE = /^\s*rollback\b/i;

pool.on('connect', (client) => {
    const original = client.query.bind(client);
    client.query = function trackedQuery(...args) {
        const first = args[0];
        const text = typeof first === 'string' ? first : (first && typeof first.text === 'string' ? first.text : '');
        if (!text) return original(...args); // 문자열이 아닌 질의(커서 등)는 건드리지 않는다

        const short = text.length < 64; // BEGIN/COMMIT은 짧다 — 긴 SQL에는 이 검사를 하지 않는다
        if (short && TX_BEGIN_RE.test(text)) { client.__inTx = true; return original(...args); }

        let bumpAfter = false;
        if (SECTION_WRITE_RE.test(text)) {
            sectionsCache.bump();
            bumpAfter = true;
            if (client.__inTx) client.__sectionsDirty = true;
        } else if (short && TX_END_RE.test(text)) {
            if (client.__sectionsDirty && !TX_ROLLBACK_RE.test(text)) bumpAfter = true; // 커밋이 끝나면 새 값이 보이기 시작한다
            client.__inTx = false;
            client.__sectionsDirty = false;
        }
        if (!bumpAfter) return original(...args);

        const done = () => sectionsCache.bump();
        const last = args[args.length - 1];
        if (typeof last === 'function') { // 콜백 방식
            args[args.length - 1] = function wrappedCallback(...cbArgs) { done(); return last.apply(this, cbArgs); };
            return original(...args);
        }
        const result = original(...args);
        if (result && typeof result.then === 'function') result.then(done, done); // 약속(Promise) 방식 — 원래 반환값은 그대로 돌려준다
        return result;
    };
});

module.exports = pool;
