// 검수 프로그램 접근 활성화 코드 설정 — 관리자가 한 번(또는 바꿀 때마다) 실행한다.
// 평문 활성화 코드는 어디에도 저장하지 않고, 해시만 code-hash.json에 남긴다.
//
//   node set-code.js <새 활성화 코드>
//
// 이 code-hash.json은 검수 프로그램을 빌드할 때(build-portable.js) 패키지 안에 포함되어 배포된다 —
// 받는 쪽 PC는 이 해시와 자신이 입력한 활성화 코드를 비교할 뿐, 원래 활성화 코드를 알 수 없다(이론상으로는
// 복제본을 뜯어서 해시를 오프라인으로 무차별 대입할 수는 있으니, 흔한 단어보다는 적당히 긴 활성화 코드를 쓸 것).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const pw = process.argv[2];
if (!pw) { console.error('사용법: node set-code.js <새 활성화 코드>'); process.exit(1); }
if (pw.length < 6) { console.error('활성화 코드가 너무 짧습니다(6자 이상 권장).'); process.exit(1); }

const salt = crypto.randomBytes(16).toString('hex');
const hash = crypto.scryptSync(pw, salt, 32).toString('hex');
const outPath = path.join(__dirname, 'code-hash.json');
fs.writeFileSync(outPath, JSON.stringify({ salt, hash }, null, 2));
console.log('활성화 코드가 설정되었습니다:', outPath);
console.log('이 파일은 검수 프로그램을 빌드할 때(build-portable.js) 자동으로 패키지에 포함됩니다.');
console.log('활성화 코드 자체는 어디에도 저장되지 않으니, 따로 기억해 두거나 안전하게 적어 두세요.');
