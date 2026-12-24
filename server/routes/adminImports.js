// 관리 콘솔 "일괄등록 이력" — 등록 목록과 "이 등록 취소(되돌리기)". 구현은 lib/importBatch.js.
const express = require('express');
const { requireAdminReauth } = require('../middleware/requireAuth');
const importBatch = require('../lib/importBatch');
const { clientIp } = require('../lib/auditLog');
const archiver = require('archiver');
const pool = require('../db');
const originals = require('../lib/deliveryOriginals');

const router = express.Router();
router.use(requireAdminReauth);

let getRunningBulkJob = () => null;
router.setRunningJobProvider = (fn) => { getRunningBulkJob = fn; };

// 오래된 이력 정리: 시작할 때 한 번, 그 뒤 6시간마다
importBatch.purgeOldBatches();
setInterval(importBatch.purgeOldBatches, 6 * 60 * 60 * 1000).unref();

router.get('/', async (req, res) => {
    const { page, pageSize, q, status, from, to } = req.query;
    res.json(await importBatch.listBatches(req.session.user, { page, pageSize, q, status, from, to }));
});

// 이 등록에서 받은 납품 원본(SHP/DBF) 내려받기 — 등록할 때 보관해 둔 파일을 manifest.json(파일별 SHA-256)과 함께 ZIP으로 준다.
router.get('/:id/originals', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: '잘못된 번호입니다.' });
    const { rows } = await pool.query('SELECT id, sigungu_code, source_label FROM bulk_import_batches WHERE id = $1', [id]);
    const b = rows[0];
    const scope = req.session.user.sigunguCode;
    if (!b || (scope && b.sigungu_code && b.sigungu_code !== scope)) return res.status(404).json({ error: '등록 이력을 찾을 수 없습니다.' });
    const manifest = originals.readManifest(b.sigungu_code, id);
    if (!manifest) return res.status(404).json({ error: '이 등록에는 보관된 납품 원본이 없습니다(원본 보관 기능이 적용되기 전의 등록입니다).' });
    const dir = originals.batchDir(b.sigungu_code, id);
    const safeLabel = String(b.source_label || '').replace(/[\\/:*?"<>|]/g, '_').trim();
    const filename = `납품원본_등록${id}${safeLabel ? '_' + safeLabel : ''}.zip`;
    // check=1 — 받을 수 있는지만 확인한다. 화면이 이걸 먼저 불러 오류(보관본 없음·권한 없음)를 안내 창으로 띄운 다음,
    // 파일은 브라우저의 일반 다운로드로 받는다(전체를 브라우저 메모리에 올렸다가 저장하지 않으므로 파일이 커도 안전하다).
    if (req.query.check === '1') return res.json({ ok: true, filename, files: manifest.fileCount, bytes: manifest.bytes });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
    const archive = archiver('zip', { zlib: { level: 5 } });
    archive.on('error', (e) => { console.error('[imports/originals]', e.message); res.destroy(e); });
    archive.pipe(res);
    archive.directory(dir, false);
    archive.finalize();
});

router.post('/:id/undo', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: '잘못된 번호입니다.' });
    // 저장 작업이 진행 중일 때는 되돌릴 수 없다(같은 행을 동시에 바꾸게 된다).
    if (getRunningBulkJob()) return res.status(409).json({ error: '일괄등록이 진행 중입니다. 끝난 뒤에 다시 시도하세요.' });
    const r = await importBatch.undoBatch(id, req.session.user, clientIp(req));
    if (!r.ok) return res.status(r.status).json({ error: r.error });
    res.json({ ok: true, missingFiles: r.missingFiles });
});

module.exports = router;
