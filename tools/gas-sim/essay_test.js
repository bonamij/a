// ✍️ 서술형 첨삭 리포트 흐름 점검 (가짜 학생·가짜 파일만 사용)
// 사용: node tools/gas-sim/essay_test.js
const path = require('path');
process.argv[2] = path.resolve(__dirname, '..', '..', 'gas');
process.argv[3] = 'alpha';
const { makeEnv } = require('./mock.js');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) pass++;
  else { fail++; console.log('FAIL:', name, extra === undefined ? '' : JSON.stringify(extra).slice(0, 400)); }
}

const sample = {
  version: 2, academyName: '테스트학원',
  students: [
    { id: 1, name: '가학생', grade: '중3', pin: '1111', pushTokens: ['tok-a'] },
    { id: 2, name: '나학생', grade: '중3', pin: '2222' },
    { id: 3, name: '동명', grade: '중3', pin: '3333' },
    { id: 4, name: '동명', grade: '중2', pin: '4444' }
  ]
};
const env = makeEnv(JSON.stringify(sample));
env.props.PUSH_DISABLED = 'true';
env.run('migrateToV2()');
env.props.ADMIN_KEY_PLAIN = 'test-admin-key-123';
env.run('hashAdminKey()');

const inbox = () => env.run("essayFolder_('inbox')");
const archive = () => env.run("essayFolder_('archive')");
const PDF = Buffer.from('%PDF-1.4 fake pdf \x00\xff bytes', 'binary');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]);

function upload(bundle, meta, opt) {
  opt = opt || {};
  const f = inbox();
  const m = Object.assign({ kind: 'aim-essay-report', v: 1, date: '2026-12-18', title: '중3 서술형 TEST', score: 9, total: 13,
    items: [{ no: 1, score: 6, pts: 6, correct: true }, { no: 2, score: 3, pts: 7 }],
    pdf: bundle + '.pdf', pages: [bundle + '_p1.png', bundle + '_p2.png'] }, meta);
  const jf = f.createFile(bundle + '.json', JSON.stringify(m));
  if (opt.old) jf.created = new Date(Date.now() - 60 * 60000);
  if (!opt.noPdf) f.createFile(bundle + '.pdf', PDF);
  m.pages.forEach(p => f.createFile(p, PNG));
}
const reports = () => env.run('snapshot_().arrays.essayReports');
const process_ = () => env.run('processEssayInbox_()');

// 1) 정상 묶음 → 초안으로 들어오고 파일은 보관함으로
upload('2026-12-18_가학생', { student: '가학생' });
let r = process_();
check('added 1', r.added === 1 && r.errors.length === 0, r);
let list = reports();
check('one report', list.length === 1, list);
const rep = list[0];
check('draft by default', rep.status === 'draft');
check('student matched', rep.studentId === 1 && rep.studentName === '가학생');
check('two pages', rep.pageIds.length === 2 && rep.pdfId);
check('inbox empty', inbox().files.length === 0, inbox().files.map(f => f.fname));
check('archive has 4', archive().files.length === 4);
check('no push for draft', env.fetches.length === 0);

// 2) 같은 묶음을 또 올리면 기록은 안 늘고 파일만 정리
upload('2026-12-18_가학생', { student: '가학생' });
r = process_();
check('duplicate skipped', r.added === 0 && r.skipped === 1, r);
check('still one', reports().length === 1);
check('dup files moved', inbox().files.length === 0);

// 3) PDF가 아직 없으면 기다리고, 오래되면 [확인필요]
upload('b_wait', { student: '나학생' }, { noPdf: true });
r = process_();
check('waiting', r.waiting === 1 && r.added === 0, r);
inbox().files.forEach(f => { f.created = new Date(Date.now() - 60 * 60000); });
r = process_();
check('missing pdf error', r.errors.length === 1 && /빠졌어요/.test(r.errors[0]), r);
check('renamed as error', inbox().files.some(f => f.fname.indexOf('[확인필요]') === 0));
r = process_();
check('error not retried', r.errors.length === 0 && r.added === 0, r);

// 4) 모르는 학생 / 동명이인 / studentId 우선
upload('c_unknown', { student: '없는학생' });
upload('d_same', { student: '동명' });
upload('e_byid', { student: '동명', studentId: 4 });
r = process_();
check('unknown + same-name errors', r.errors.length === 2 && r.added === 1, r);
check('studentId wins', reports().some(x => x.bundle === 'e_byid' && x.studentId === 4));

// 5) 관리자: 파일 꺼내기
let res = env.admin('adminEssayFile', { reportId: rep.id, page: 'pdf' });
check('admin pdf ok', res.ok && res.mime === 'application/pdf' && Buffer.from(res.base64, 'base64').equals(PDF), res);
res = env.admin('adminEssayFile', { reportId: rep.id, page: 1 });
check('admin page2 png', res.ok && Buffer.from(res.base64, 'base64').equals(PNG), res);
res = env.admin('adminEssayFile', { reportId: rep.id, page: 5 });
check('bad page refused', res.ok === false, res);
res = env.v2('adminEssayFile', { reportId: rep.id, page: 'pdf' });
check('no admin key refused', res.ok === false, res);

// 6) 학부모: 초안은 안 보이고, 공개하면 보이고 알림 한 번
let login = env.v2('parentLogin', { name: '가학생', pin: '1111' });
check('parent login', login.ok && login.token, login);
const token = login.token;
let load = env.v2('parentLoad', { token, studentId: 1 });
check('draft hidden', load.ok && (load.data.essayReports || []).length === 0, load.data && load.data.essayReports);
res = env.v2('parentEssayFile', { token, studentId: 1, reportId: rep.id, page: 0 });
check('draft file refused', res.ok === false, res);

delete env.props.PUSH_DISABLED;
const before = env.fetches.length;
res = env.admin('adminEssayPublish', { reportId: rep.id });
check('publish ok', res.ok && res.status === 'published' && res.notified === true, res);
check('push sent', env.fetches.length > before, env.fetches.length);
const afterFirst = env.fetches.length;
env.admin('adminEssayPublish', { reportId: rep.id, publish: false });
res = env.admin('adminEssayPublish', { reportId: rep.id });
check('re-publish no second push', res.notified === false && env.fetches.length === afterFirst, res);
env.props.PUSH_DISABLED = 'true';

load = env.v2('parentLoad', { token, studentId: 1 });
const pr = (load.data.essayReports || [])[0];
check('published visible', pr && pr.score === 9 && pr.pageCount === 2, load.data.essayReports);
check('drive ids hidden', pr && !pr.pdfId && !pr.pageIds && !pr.bundle);
res = env.v2('parentEssayFile', { token, studentId: 1, reportId: rep.id, page: 0 });
check('parent page ok', res.ok && Buffer.from(res.base64, 'base64').equals(PNG), res);
res = env.v2('parentEssayFile', { token, studentId: 1, reportId: rep.id, page: 'pdf' });
check('parent pdf ok', res.ok && res.mime === 'application/pdf', res);

// 다른 학생 리포트는 못 봄
const other = reports().find(x => x.studentId === 4);
env.admin('adminEssayPublish', { reportId: other.id });
res = env.v2('parentEssayFile', { token, studentId: 1, reportId: other.id, page: 0 });
check('other student refused', res.ok === false, res);
res = env.v2('parentEssayFile', { token, studentId: 4, reportId: other.id, page: 0 });
check('not my child refused', res.ok === false, res);

// 7) 자동 공개 켜면 바로 공개 + 알림
res = env.admin('adminEssayAutoPublish', { on: true });
check('auto on', res.ok && res.on === true, res);
delete env.props.PUSH_DISABLED;
const b2 = env.fetches.length;
upload('f_auto', { student: '가학생', date: '2026-12-19' });
r = process_();
check('auto published', r.reports[0] && r.reports[0].status === 'published', r);
check('auto push', env.fetches.length > b2);
env.props.PUSH_DISABLED = 'true';

// 8) 관리자 전체 불러오기에 essayReports 가 실려요
const adm = env.admin('adminLoad', {});
check('adminLoad has essayReports', adm.ok && Array.isArray(adm.data.essayReports) && adm.data.essayReports.length >= 3, Object.keys(adm.data || {}));

// 9) 트리거 설치
env.run('installTriggers()');
check('essay trigger installed', env.triggers.filter(t => t === 'processEssayInbox').length === 1, env.triggers);
env.run('installTriggers()');
check('essay trigger not doubled', env.triggers.filter(t => t === 'processEssayInbox').length === 1, env.triggers);

console.log(`essay_test: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

