// 사용자도로관리 API — 공식 도로망도에 없는 임의 구간/지점(포트홀 보수, 민원,
// 시설물 점검 등)에 대해 사용자가 지도에 직접 노선을 그려 업무 이력을 남기는
// 기능. road_sections(공식 구간 대장)와는 별개의 데이터/테이블이다.
const fs = require('fs');
const path = require('path');
const express = require('express');
const { roadIssueDir } = require('../lib/uploadPaths');
const multer = require('multer');
const pool = require('../db');
const config = require('../config');
const { requireAuth, requireAdmin } = require('../middleware/requireAuth');
const { reprojectFromWgs84, EXPORT_TARGET_EPSG } = require('../lib/crsRegistry');

const router = express.Router();

const CATEGORIES = ['도로구조(점용 등) 현황', '도로 보수 현황', '시설물 보수 현황'];
const STATUSES = ['공사중', '준공완료', '민원제기', '소송', '행정명령', '기타'];
const EDITABLE_FIELDS = ['category', 'team', 'status', 'title', 'content'];
// 처리 흐름 관리용 추가 컬럼(담당자·처리기한). 서버를 켠 뒤 처음 요청 때 한 번 만들어 두고, 만들 수 없으면(권한 등) 이 두 칸만 빼고 동작한다.
const FLOW_FIELDS = ['assignee', 'due_date'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
let flowColsPromise = null;
function ensureFlowColumns() {
    if (!flowColsPromise) {
        flowColsPromise = pool
            .query('ALTER TABLE road_issues ADD COLUMN IF NOT EXISTS assignee VARCHAR(50), ADD COLUMN IF NOT EXISTS due_date DATE')
            .then(() => true)
            .catch(async (e) => {
                try {
                    const { rows } = await pool.query(
                        `SELECT column_name FROM information_schema.columns WHERE table_name = 'road_issues' AND column_name = ANY($1)`, [FLOW_FIELDS]
                    );
                    if (rows.length === FLOW_FIELDS.length) return true;
                } catch (e2) { /* 아래 경고로 */ }
                console.warn('[road-issues] 담당자·처리기한 칸을 만들지 못해 이 두 칸 없이 동작합니다. server/db/schema.sql 을 적용하세요:', e.message);
                return false;
            });
    }
    return flowColsPromise;
}
// 조회 SQL에 끼우는 조각 — 칸이 없으면 빈 값으로 채워 응답 모양을 같게 한다.
function flowSelect(hasFlow, alias) {
    const a = alias ? alias + '.' : '';
    return hasFlow
        ? `, ${a}assignee AS assignee, to_char(${a}due_date, 'YYYY-MM-DD') AS due_date`
        : ', NULL::text AS assignee, NULL::text AS due_date';
}
// RETURNING * / SELECT * 결과의 due_date(DATE → JS Date)를 'YYYY-MM-DD' 글자로 맞춘다.
function normRecord(r) {
    if (r && r.due_date instanceof Date) {
        const d = r.due_date;
        r.due_date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }
    return r;
}

// 처리 단계 기록(road_issue_history): 처리현황·담당자·처리기한이 바뀔 때마다 누가 언제 무엇을 어떻게 바꿨는지 한 줄씩 남긴다.
// 기록이 실패해도 원래 저장은 막지 않는다(표를 만들 수 없는 환경에서도 업무 이력 자체는 동작해야 하므로).
let historyReady = null;
function ensureHistoryTable() {
    if (!historyReady) {
        historyReady = pool.query(`
            CREATE TABLE IF NOT EXISTS road_issue_history (
                id SERIAL PRIMARY KEY,
                issue_id INTEGER NOT NULL REFERENCES road_issues(id) ON DELETE CASCADE,
                changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                user_id INTEGER,
                username VARCHAR(50),
                kind VARCHAR(10) NOT NULL,   -- create | status | assignee | due | note
                from_value TEXT,
                to_value TEXT,
                note TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_road_issue_history_issue ON road_issue_history(issue_id, changed_at);
        `).then(() => true).catch((e) => { console.warn('[road-issues] 처리 단계 기록 표를 만들지 못해 기록 없이 동작합니다:', e.message); historyReady = Promise.resolve(false); return false; });
    }
    return historyReady;
}
async function recordHistory(issueId, user, entries) {
    if (!entries.length || !(await ensureHistoryTable())) return;
    try {
        for (const e of entries) {
            await pool.query(
                'INSERT INTO road_issue_history (issue_id, user_id, username, kind, from_value, to_value, note) VALUES ($1,$2,$3,$4,$5,$6,$7)',
                [issueId, user.id || null, user.username ? String(user.username).slice(0, 50) : null, e.kind, e.from ?? null, e.to ?? null, e.note ?? null]
            );
        }
    } catch (err) { console.warn('[road-issues] 처리 단계 기록 실패(무시):', err.message); }
}
const dateStr = (v) => (v instanceof Date ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}` : (v ? String(v).slice(0, 10) : null));
const cleanNote = (v) => { const t = String(v || '').trim().slice(0, 200); return t || null; };

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 200 * 1024 * 1024 } });

router.use(requireAuth);
router.use(async (req, res, next) => {
    try { req.hasFlowCols = await ensureFlowColumns(); next(); } catch (e) { next(e); }
});

function outsideJurisdiction(userSigungu, rowSigungu) {
    return !!userSigungu && !!rowSigungu && userSigungu !== rowSigungu;
}

function fixMultipartFilename(name) {
    return Buffer.from(name, 'latin1').toString('utf8');
}

function validateBody(body) {
    if (!CATEGORIES.includes(body.category)) return `알 수 없는 업무구분입니다: ${body.category}`;
    if (body.status !== undefined && body.status !== null && !STATUSES.includes(body.status)) {
        return `알 수 없는 처리현황입니다: ${body.status}`;
    }
    if (!body.title || !String(body.title).trim()) return '제목을 입력해주세요.';
    if (body.due_date !== undefined && body.due_date !== null && body.due_date !== '') {
        if (!DATE_RE.test(String(body.due_date)) || Number.isNaN(Date.parse(body.due_date))) return '처리기한을 정확히 입력하세요.';
    }
    if (body.assignee && String(body.assignee).length > 50) return '담당자는 50자까지 입력할 수 있습니다.';
    return null;
}

// 데이터보기 트리: 업무구분 3종으로 그룹핑(관할 시군구만, 3그룹 항상 다 내려줌)
router.get('/tree', async (req, res) => {
    const userSigungu = req.session.user.sigunguCode;
    const { rows } = await pool.query(
        `SELECT id, category, title, status, sigungu_code, geom, geom->>'type' AS geom_type${flowSelect(req.hasFlowCols)} FROM road_issues ORDER BY created_at DESC`
    );
    const visible = rows.filter((r) => !outsideJurisdiction(userSigungu, r.sigungu_code));

    const byCategory = new Map(CATEGORIES.map((c) => [c, []]));
    for (const row of visible) {
        if (!byCategory.has(row.category)) byCategory.set(row.category, []);
        byCategory.get(row.category).push({
            id: row.id, title: row.title, status: row.status, geomType: row.geom_type, geom: row.geom,
            assignee: row.assignee || null, dueDate: row.due_date || null,
        });
    }

    const tree = CATEGORIES.map((category) => ({ category, items: byCategory.get(category) || [] }));
    res.json({ tree, categories: CATEGORIES, statuses: STATUSES });
});

// 사용자가 등록한 항목을 GeoJSON FeatureCollection으로 내려준다(관할 시군구만).
// ?ids=1,2,3 을 넘기면 해당 id만 필터링(트리에서 체크된 항목만 받을 때 사용).
router.get('/geojson', async (req, res) => {
    const userSigungu = req.session.user.sigunguCode;
    const { rows } = await pool.query(
        `SELECT id, category, team, status, title, content, geom, sigungu_code, created_at${flowSelect(req.hasFlowCols)}
         FROM road_issues ORDER BY created_at DESC`
    );
    let visible = rows.filter((r) => !outsideJurisdiction(userSigungu, r.sigungu_code));

    if (req.query.ids) {
        const idSet = new Set(String(req.query.ids).split(',').map((s) => parseInt(s, 10)).filter((n) => !Number.isNaN(n)));
        visible = visible.filter((r) => idSet.has(r.id));
    }

    // 내려받는 파일의 좌표계는 노선 내보내기와 같은 EPSG:5179(UTM-K)로 통일한다(DB에는 4326으로 저장돼 있어 여기서 변환).
    // GeoJSON 최신 규격은 4326만 인정하지만, QGIS 등은 아래 crs 항목(옛 규격)을 읽어 좌표계를 올바르게 잡는다. 좌표는 mm 단위로 줄인다.
    const toExportCrs = (geom) => JSON.parse(JSON.stringify(reprojectFromWgs84(geom, EXPORT_TARGET_EPSG)), (k, v) => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v));
    const features = visible.filter((r) => r.geom).map((r) => ({
        type: 'Feature',
        geometry: toExportCrs(r.geom),
        properties: {
            id: r.id, category: r.category, team: r.team, status: r.status,
            title: r.title, content: r.content, assignee: r.assignee, due_date: r.due_date, created_at: r.created_at,
        },
    }));

    res.setHeader('Content-Disposition', 'attachment; filename="user_road_issues.geojson"');
    res.json({ type: 'FeatureCollection', crs: { type: 'name', properties: { name: 'urn:ogc:def:crs:EPSG::5179' } }, features });
});

router.get('/:id/history', async (req, res) => {
    const found = await pool.query('SELECT sigungu_code FROM road_issues WHERE id = $1', [req.params.id]);
    if (!found.rows.length || outsideJurisdiction(req.session.user.sigunguCode, found.rows[0].sigungu_code)) return res.json({ items: [] });
    if (!(await ensureHistoryTable())) return res.json({ items: [] });
    const { rows } = await pool.query(
        'SELECT id, changed_at, username, kind, from_value, to_value, note FROM road_issue_history WHERE issue_id = $1 ORDER BY changed_at, id', [req.params.id]
    );
    res.json({ items: rows });
});

router.get('/:id', async (req, res) => {
    const { rows } = await pool.query('SELECT * FROM road_issues WHERE id = $1', [req.params.id]);
    const record = normRecord(rows[0]);
    if (!record) return res.json({ record: null });
    if (outsideJurisdiction(req.session.user.sigunguCode, record.sigungu_code)) {
        return res.json({ record: null });
    }
    res.json({ record });
});

router.post('/', async (req, res) => {
    const body = req.body || {};
    const err = validateBody(body);
    if (err) return res.status(400).json({ error: err });
    if (!body.geom) return res.status(400).json({ error: '경로(geom)가 없습니다.' });

    const userId = req.session.user.id;
    const userSigungu = req.session.user.sigunguCode;

    const values = [
        body.category, body.team || null, body.status || '민원제기', body.title, body.content || null,
        JSON.stringify(body.geom), userSigungu || null, userId,
    ];
    let flowCols = '';
    let flowVals = '';
    if (req.hasFlowCols) {
        values.push(String(body.assignee || '').trim() || null, body.due_date || null);
        flowCols = ', assignee, due_date';
        flowVals = `, $${values.length - 1}, $${values.length}`;
    }
    const { rows } = await pool.query(
        `INSERT INTO road_issues (category, team, status, title, content, geom, sigungu_code, created_by, updated_by${flowCols})
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8${flowVals}) RETURNING *`,
        values
    );
    await recordHistory(rows[0].id, req.session.user, [{ kind: 'create', to: rows[0].status, note: cleanNote(body.note) }]);
    res.status(201).json({ record: normRecord(rows[0]) });
});

router.put('/:id', async (req, res) => {
    const { id } = req.params;
    const existing = await pool.query(`SELECT sigungu_code, status${req.hasFlowCols ? ', assignee, due_date' : ''} FROM road_issues WHERE id = $1`, [id]);
    if (existing.rows.length === 0) return res.status(404).json({ error: '항목을 찾을 수 없습니다.' });
    if (outsideJurisdiction(req.session.user.sigunguCode, existing.rows[0].sigungu_code)) {
        return res.status(403).json({ error: '관할 시군구 밖의 항목입니다.' });
    }
    const before = existing.rows[0];

    const body = req.body || {};
    const err = validateBody(body);
    if (err) return res.status(400).json({ error: err });

    const userId = req.session.user.id;
    // 담당자·처리기한은 요청에 아예 없으면(경로만 고치는 요청 등) 기존 값을 그대로 둔다 — 없는 값을 비운 것으로 보면 안 된다.
    const fields = req.hasFlowCols ? [...EDITABLE_FIELDS, ...FLOW_FIELDS.filter((f) => body[f] !== undefined)] : EDITABLE_FIELDS;
    const setClauses = fields.map((f, i) => `${f} = $${i + 2}`);
    const values = [id, ...fields.map((f) => (body[f] === undefined || body[f] === '' ? null : body[f]))];
    let geomClause = '';
    if (body.geom) {
        values.push(JSON.stringify(body.geom));
        geomClause = `, geom = $${values.length}`;
    }

    const { rows } = await pool.query(
        `UPDATE road_issues SET ${setClauses.join(', ')}${geomClause}, updated_by = $${values.length + 1}, updated_at = now()
         WHERE id = $1 RETURNING *`,
        [...values, userId]
    );
    const after = normRecord(rows[0]);
    const entries = [];
    const note = cleanNote(body.note);
    if (before.status !== after.status) entries.push({ kind: 'status', from: before.status, to: after.status });
    if (req.hasFlowCols) {
        if ((before.assignee || null) !== (after.assignee || null)) entries.push({ kind: 'assignee', from: before.assignee, to: after.assignee });
        if (dateStr(before.due_date) !== dateStr(after.due_date)) entries.push({ kind: 'due', from: dateStr(before.due_date), to: dateStr(after.due_date) });
    }
    if (entries.length) entries[0].note = note;           // 메모는 이번 변경의 사유로 첫 줄에 붙인다
    else if (note) entries.push({ kind: 'note', note });  // 바뀐 것은 없고 메모만 남긴 경우
    await recordHistory(after.id, req.session.user, entries);
    res.json({ record: after });
});

// 삭제는 관리자만 — road_sections와 동일한 정책. 프론트 admin-mode는 UI 노출만
// 제어할 뿐이라 실제 권한은 여기서 강제해야 한다.
router.delete('/:id', requireAdmin, async (req, res) => {
    const { id } = req.params;
    const existing = await pool.query('SELECT sigungu_code FROM road_issues WHERE id = $1', [id]);
    if (existing.rows.length === 0) return res.status(404).json({ error: '항목을 찾을 수 없습니다.' });
    if (outsideJurisdiction(req.session.user.sigunguCode, existing.rows[0].sigungu_code)) {
        return res.status(403).json({ error: '관할 시군구 밖의 항목입니다.' });
    }
    await pool.query('DELETE FROM road_issues WHERE id = $1', [id]);
    res.json({ ok: true });
});

router.get('/:id/files', async (req, res) => {
    const { rows } = await pool.query(
        `SELECT f.id, f.original_name, f.uploaded_at, a.display_name AS uploaded_by_name
         FROM road_issue_files f LEFT JOIN accounts a ON a.id = f.uploaded_by
         WHERE f.issue_id = $1 ORDER BY f.uploaded_at DESC`,
        [req.params.id]
    );
    res.json({ files: rows });
});

router.post('/:id/files', upload.single('file'), async (req, res) => {
    const { id } = req.params;
    const issue = await pool.query('SELECT sigungu_code FROM road_issues WHERE id = $1', [id]);
    if (issue.rows.length === 0) return res.status(404).json({ error: '항목을 찾을 수 없습니다.' });
    if (outsideJurisdiction(req.session.user.sigunguCode, issue.rows[0].sigungu_code)) {
        return res.status(403).json({ error: '관할 시군구 밖의 항목입니다.' });
    }
    if (!req.file) return res.status(400).json({ error: '파일이 없습니다.' });

    const userId = req.session.user.id;
    const originalName = fixMultipartFilename(req.file.originalname);

    const dir = roadIssueDir(issue.rows[0].sigungu_code, id);
    fs.mkdirSync(dir, { recursive: true });
    const storedPath = path.join(dir, `${Date.now()}_${originalName.replace(/[/\\]/g, '_')}`);
    fs.writeFileSync(storedPath, req.file.buffer);

    const { rows } = await pool.query(
        `INSERT INTO road_issue_files (issue_id, original_name, stored_path, uploaded_by)
         VALUES ($1, $2, $3, $4) RETURNING id, original_name, uploaded_at`,
        [id, originalName, storedPath, userId]
    );
    res.status(201).json({ file: rows[0] });
});

router.get('/files/:fileId', async (req, res) => {
    const { rows } = await pool.query(
        `SELECT f.*, i.sigungu_code FROM road_issue_files f
         JOIN road_issues i ON i.id = f.issue_id WHERE f.id = $1`,
        [req.params.fileId]
    );
    const file = rows[0];
    if (!file) return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
    if (outsideJurisdiction(req.session.user.sigunguCode, file.sigungu_code)) {
        return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
    }
    if (!fs.existsSync(file.stored_path)) return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
    res.download(file.stored_path, file.original_name);
});

router.delete('/files/:fileId', async (req, res) => {
    const { rows } = await pool.query(
        `SELECT f.*, i.sigungu_code FROM road_issue_files f
         JOIN road_issues i ON i.id = f.issue_id WHERE f.id = $1`,
        [req.params.fileId]
    );
    const file = rows[0];
    if (!file) return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
    if (outsideJurisdiction(req.session.user.sigunguCode, file.sigungu_code)) {
        return res.status(404).json({ error: '파일을 찾을 수 없습니다.' });
    }
    await pool.query('DELETE FROM road_issue_files WHERE id = $1', [file.id]);
    fs.promises.unlink(file.stored_path).catch(() => {});
    res.json({ ok: true });
});

module.exports = router;
