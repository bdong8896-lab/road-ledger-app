// 업로드된 ZIP을 여는 공용 함수 — 한국어 Windows ZIP의 파일명(CP949)을 제대로 읽는다.
//
// 한국어 Windows(탐색기·반디집 등)로 만든 ZIP은 파일명을 UTF-8이 아니라 CP949로 저장하는데,
// adm-zip은 기본적으로 UTF-8로 읽어서 한글 이름이 전부 깨진다("신규/" → "����/").
// adm-zip 0.6.1부터는 같은 이름의 항목이 둘 이상이면 ZIP 자체를 거부하는 보안 검사가
// 생겼는데(GHSA-p634-w6r4-rjp2), 깨진 결과 "삭제/·신규/·원본/·통합/"이 모두 같은 "����/"가
// 되어 "중복"으로 판정 → 실제 납품 ZIP의 일괄등록이 아예 실패했다(2026-10 확인).
// 그래서 이름이 올바른 UTF-8이면 UTF-8로, 아니면 CP949로 읽는다(보안 검사는 그대로 유지).
const AdmZip = require('adm-zip');
const iconv = require('iconv-lite');

const KOREAN_AWARE_DECODER = {
    efs: false,
    encode: (str) => iconv.encode(str, 'cp949'),
    decode: (buf) => {
        const utf8 = buf.toString('utf8');
        return Buffer.from(utf8, 'utf8').equals(buf) ? utf8 : iconv.decode(buf, 'cp949');
    },
};

function openZip(zipPath) {
    return new AdmZip(zipPath, { decoder: KOREAN_AWARE_DECODER });
}

// adm-zip은 ZIP 파일 전체를 메모리(Buffer)로 읽는데, Node는 2GiB 넘는 파일을 한 번에 못 읽는다
// (ERR_FS_FILE_TOO_LARGE). 큰 ZIP은 이 함수로 풀어야 한다 — 목차만 읽고 파일을 하나씩 디스크로 흘려보내므로
// 메모리를 거의 쓰지 않고 4GB를 넘는 ZIP64도 풀 수 있다. 파일명 해석은 openZip과 같다(UTF-8 아니면 CP949).
const STREAM_ZIP_MIN_BYTES = 1024 * 1024 * 1024; // 이 크기 이상이면 스트리밍으로 푼다

async function extractZipStreaming(zipPath, destDir) {
    const fs = require('fs');
    const path = require('path');
    const { pipeline } = require('stream/promises');
    const unzipper = require('unzipper');
    const directory = await unzipper.Open.file(zipPath);
    const root = path.resolve(destDir);
    let count = 0;
    for (const entry of directory.files) {
        const raw = entry.pathBuffer || Buffer.from(entry.path, 'utf8');
        const name = KOREAN_AWARE_DECODER.decode(raw).replace(/\\/g, '/');
        const target = path.resolve(root, name);
        if (target !== root && !target.startsWith(root + path.sep)) throw new Error('ZIP 안에 폴더 밖을 가리키는 경로가 있습니다: ' + name);
        if (entry.type === 'Directory' || name.endsWith('/')) { fs.mkdirSync(target, { recursive: true }); continue; }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        await pipeline(entry.stream(), fs.createWriteStream(target));
        count++;
    }
    return count;
}

module.exports = { openZip, extractZipStreaming, STREAM_ZIP_MIN_BYTES };
