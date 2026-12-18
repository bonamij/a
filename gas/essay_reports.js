/**
 * ============================================================================
 * ✍️ 서술형 첨삭 리포트 — 2026-12-18
 * ============================================================================
 * 리포트는 원장님 PC의 Claude가 만들어서, 원장님 구글 드라이브의
 * 「아임 서술형 첨삭 수신함」 폴더에 한 묶음씩 올려요.
 *   <묶음>.json   : 학생 이름·날짜·점수 같은 정보 (아래 ESSAY_SIDECAR 설명)
 *   <묶음>.pdf    : 인쇄용 리포트
 *   <묶음>_p1.png … : 폰에서 바로 보는 쪽 그림
 *
 * processEssayInbox (트리거 10분마다) 가 수신함을 보고
 *   → essayReports 에 기록 → 파일은 「아임 서술형 첨삭 보관」으로 옮겨요.
 * 파일은 링크 공유를 하지 않아요. 로그인한 관리자·학생·학부모에게만
 * 서버가 꺼내서 보내줘요 (adminEssayFile / parentEssayFile).
 *
 * 공개: settings.essayAutoPublish 가 true 면 바로 공개, 아니면 '초안'으로 들어와서
 *       관리자 앱에서 「공개」를 눌러야 학생·학부모에게 보여요. 공개할 때 알림을 보내요.
 * ============================================================================
 *
 * ESSAY_SIDECAR (json) 예시
 * { "kind":"aim-essay-report", "v":1,
 *   "student":"김근영", "studentId":(있으면 우선), "date":"2026-12-18",
 *   "setId":"set-2026-12-18", "title":"중3 서술형 TEST", "range":"…",
 *   "score":9, "total":13,
 *   "items":[{"no":1,"score":6,"pts":6,"correct":true,"summary":"…"}],
 *   "focus":"이번 주 한 가지", "pdf":"<묶음>.pdf", "pages":["<묶음>_p1.png", …] }
 */

const ESSAY = {
  INBOX: '아임 서술형 첨삭 수신함',
  ARCHIVE: '아임 서술형 첨삭 보관',
  ERROR_PREFIX: '[확인필요] ',
  WAIT_MINUTES: 30,          // 짝 파일이 아직 덜 올라왔으면 이만큼 기다려요
  MAX_PAGES: 12
};

function essayFolder_(which) {
  // 테스트 사본은 스크립트 속성 ESSAY_FOLDER_PREFIX 로 다른 폴더를 써요 (실제 리포트와 안 섞이게)
  const prefix = props_().getProperty('ESSAY_FOLDER_PREFIX') || '';
  const name = prefix + (which === 'archive' ? ESSAY.ARCHIVE : ESSAY.INBOX);
  const it = DriveApp.getFoldersByName(name);
  if (it.hasNext()) return it.next();
  return DriveApp.createFolder(name);
}

/** 트리거용 — 실패해도 다음 10분에 다시 봐요 */
function processEssayInbox() {
  try {
    const r = processEssayInbox_();
    if (r.added || r.errors.length) Logger.log('서술형 수신함: ' + JSON.stringify(r));
    return r;
  } catch (e) {
    Logger.log('서술형 수신함 오류: ' + (e.stack || e.message));
    return { added: 0, skipped: 0, waiting: 0, errors: [e.message] };
  }
}

function essayStr_(v, max) {
  return String(v == null ? '' : v).trim().slice(0, max || 200);
}

function essayNum_(v) {
  const n = Number(v);
  return isFinite(n) ? Math.round(n * 10) / 10 : null;
}

function processEssayInbox_() {
  const inbox = essayFolder_('inbox');
  const out = { added: 0, skipped: 0, waiting: 0, errors: [], reports: [] };

  const byName = {};
  const it = inbox.getFiles();
  while (it.hasNext()) {
    const f = it.next();
    byName[f.getName()] = f;
  }
  const sidecars = Object.keys(byName).filter(function (n) {
    return /\.json$/i.test(n) && n.indexOf(ESSAY.ERROR_PREFIX) !== 0;
  });
  if (!sidecars.length) return out;

  const snap = snapshot_();
  const students = snap.arrays.students.filter(function (s) { return !s.withdrawDate; });
  const existing = snap.arrays.essayReports || [];
  const autoPublish = snap.maps.settings && snap.maps.settings.essayAutoPublish === true;
  const now = new Date();

  const ops = [];
  const moves = [];      // 기록이 저장되면 보관함으로 옮길 파일들
  const published = [];

  sidecars.forEach(function (jsonName) {
    const jf = byName[jsonName];
    const bundle = jsonName.replace(/\.json$/i, '');
    function fail(msg) {
      out.errors.push(jsonName + ': ' + msg);
      try { jf.setName(ESSAY.ERROR_PREFIX + jsonName); } catch (e) { /* 이름을 못 바꿔도 다음에 또 알려줘요 */ }
    }

    let meta;
    try { meta = JSON.parse(jf.getBlob().getDataAsString()); } catch (e) { return fail('json을 읽지 못했어요'); }
    if (!meta || meta.kind !== 'aim-essay-report') return fail('서술형 리포트 묶음이 아니에요');

    // 이미 들어온 묶음이면 파일만 정리해요 (같은 걸 두 번 올렸을 때)
    if (existing.some(function (r) { return r.bundle === bundle; })) {
      out.skipped++;
      moves.push(jf);
      [meta.pdf].concat(meta.pages || []).forEach(function (n) { if (byName[n]) moves.push(byName[n]); });
      return;
    }

    // 짝 파일(PDF·쪽 그림)이 다 올라왔는지
    const pdfName = essayStr_(meta.pdf, 200);
    const pageNames = (Array.isArray(meta.pages) ? meta.pages : []).slice(0, ESSAY.MAX_PAGES).map(function (n) { return essayStr_(n, 200); });
    const missing = [pdfName].concat(pageNames).filter(function (n) { return !n || !byName[n]; });
    if (missing.length) {
      const ageMin = (now - jf.getDateCreated()) / 60000;
      if (ageMin < ESSAY.WAIT_MINUTES) { out.waiting++; return; }
      return fail('파일이 빠졌어요: ' + missing.join(', '));
    }

    // 학생 찾기 — id가 있으면 id, 없으면 이름 (동명이인이면 멈춰요)
    let student = null;
    if (meta.studentId != null && meta.studentId !== '') {
      student = students.find(function (s) { return String(s.id) === String(meta.studentId); }) || null;
    } else {
      const key = normalizeName_(meta.student);
      const same = students.filter(function (s) { return normalizeName_(s.name) === key; });
      if (same.length > 1) return fail('같은 이름 학생이 ' + same.length + '명이에요. studentId를 넣어주세요');
      student = same[0] || null;
    }
    if (!student) return fail('학생을 찾지 못했어요: ' + essayStr_(meta.student, 40));

    const score = essayNum_(meta.score), total = essayNum_(meta.total);
    if (score == null || total == null || total <= 0) return fail('점수가 이상해요');
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(meta.date)) ? String(meta.date) : kstToday_();

    const record = {
      id: newServerId_(),
      studentId: student.id,
      studentName: student.name,
      date: date,
      setId: essayStr_(meta.setId, 80),
      title: essayStr_(meta.title, 80) || '서술형 TEST',
      range: essayStr_(meta.range, 120),
      score: score,
      total: total,
      items: (Array.isArray(meta.items) ? meta.items : []).slice(0, 30).map(function (x) {
        return {
          no: essayNum_(x.no), score: essayNum_(x.score), pts: essayNum_(x.pts),
          correct: x.correct === true, summary: essayStr_(x.summary, 160)
        };
      }),
      focus: essayStr_(meta.focus, 200),
      bundle: bundle,
      pdfId: byName[pdfName].getId(),
      pdfName: pdfName,
      pageIds: pageNames.map(function (n) { return byName[n].getId(); }),
      status: autoPublish ? 'published' : 'draft',
      createdAt: now.toISOString()
    };
    if (autoPublish) { record.publishedAt = record.createdAt; record.notifiedAt = record.createdAt; }

    ops.push({ op: 'put', c: 'essayReports', id: String(record.id), data: record });
    moves.push(jf, byName[pdfName]);
    pageNames.forEach(function (n) { moves.push(byName[n]); });
    if (autoPublish) published.push({ record: record, student: student });
    out.reports.push({ student: student.name, date: date, score: score, total: total, status: record.status });
    out.added++;
  });

  if (ops.length) {
    const result = withLock_(function () { return commitOps_(ops, 'essay-inbox'); });
    if (result.rejected.length) out.errors.push('저장 거절 ' + result.rejected.length + '건: ' + result.rejected[0].message);
  }

  // 기록이 저장된 뒤에만 파일을 옮겨요 (중간에 실패하면 다음 번에 다시 처리)
  if (moves.length) {
    const archive = essayFolder_('archive');
    moves.forEach(function (f) { try { f.moveTo(archive); } catch (e) { Logger.log('보관함 이동 실패: ' + e.message); } });
  }

  published.forEach(function (p) { notifyEssayReport_(p.student, p.record); });
  return out;
}

function notifyEssayReport_(student, record) {
  try {
    sendPushToTokens(student.pushTokens, '✍️ 서술형 첨삭 리포트가 도착했어요',
      record.date + ' ' + record.title + ' · ' + record.score + '/' + record.total + '점', './parent_portal.html');
  } catch (e) {
    Logger.log('서술형 알림 실패: ' + e.message);
  }
}

/* ------------------------------ 파일 꺼내기 ------------------------------ */

// page: 'pdf' 또는 0부터 시작하는 쪽 번호
function essayFilePayload_(report, page) {
  let fileId, mime;
  if (page === 'pdf') { fileId = report.pdfId; mime = 'application/pdf'; }
  else {
    const i = Number(page);
    if (!(i >= 0) || !report.pageIds || i >= report.pageIds.length) throw storeError_('NOT_FOUND', '그 쪽은 없어요.');
    fileId = report.pageIds[i]; mime = 'image/png';
  }
  let file;
  try { file = DriveApp.getFileById(fileId); } catch (e) { throw storeError_('NOT_FOUND', '리포트 파일을 찾지 못했어요. 드라이브에서 지워졌을 수 있어요.'); }
  return {
    ok: true,
    mime: mime,
    name: page === 'pdf' ? (report.pdfName || 'report.pdf') : ('page' + (Number(page) + 1) + '.png'),
    pages: (report.pageIds || []).length,
    base64: Utilities.base64Encode(file.getBlob().getBytes())
  };
}

function findEssayReport_(snap, reportId) {
  const r = (snap.arrays.essayReports || []).find(function (x) { return String(x.id) === String(reportId); });
  if (!r) throw storeError_('NOT_FOUND', '리포트를 찾지 못했어요. 새로고침해주세요.');
  return r;
}

function adminEssayFile_(body) {
  const snap = snapshot_();
  return essayFilePayload_(findEssayReport_(snap, body.reportId), body.page);
}

function adminEssayPublish_(body) {
  const publish = body.publish !== false;
  const snap = snapshot_();
  const report = findEssayReport_(snap, body.reportId);
  const now = new Date().toISOString();
  const op = { op: 'patch', c: 'essayReports', id: String(report.id), set: { status: publish ? 'published' : 'draft' } };
  const firstTime = publish && !report.notifiedAt;
  if (publish) { op.set.publishedAt = report.publishedAt || now; if (firstTime) op.set.notifiedAt = now; }
  const result = withLock_(function () { return commitOps_([op], 'admin:essay'); });
  if (firstTime) {
    const s = snap.arrays.students.find(function (x) { return String(x.id) === String(report.studentId); });
    if (s && !s.withdrawDate) notifyEssayReport_(s, report);
  }
  return { ok: true, rev: result.rev, status: publish ? 'published' : 'draft', notified: firstTime };
}

/** 다음 리포트부터 바로 공개할지 (true) / 초안으로 받을지 (false) */
function adminEssayAutoPublish_(body) {
  const on = body.on === true;
  const result = withLock_(function () { return commitOps_([{ op: 'put', c: 'settings', id: 'essayAutoPublish', data: on }], 'admin:essay'); });
  return { ok: true, rev: result.rev, on: on };
}

function parentEssayFile_(body) {
  const snap = snapshot_();
  const session = parentSessionFromToken_(body.token, snap.arrays.students);
  const student = requireStudentAccess_(session.allowed, body.studentId);
  const report = findEssayReport_(snap, body.reportId);
  if (String(report.studentId) !== String(student.id) || report.status !== 'published') {
    throw storeError_('FORBIDDEN', '이 리포트는 볼 수 없어요.');
  }
  return essayFilePayload_(report, body.page);
}

/** 학생·학부모에게 내려줄 때는 드라이브 파일 id를 빼요 (쪽 수만) */
function essayReportsForParent_(list, studentId) {
  return (list || []).filter(function (r) {
    return String(r.studentId) === String(studentId) && r.status === 'published';
  }).map(function (r) {
    const c = Object.assign({}, r);
    c.pageCount = (r.pageIds || []).length;
    delete c.pdfId; delete c.pageIds; delete c.bundle; delete c.notifiedAt;
    return c;
  });
}

/**
 * 트리거가 없으면 만들어요 — 관리자 앱을 열 때 불러서, 원장님이 편집기를 안 열어도 되게.
 * (6시간에 한 번만 실제로 확인해요)
 */
function ensureEssayTrigger_() {
  try {
    const cache = CacheService.getScriptCache();
    if (cache.get('essayTriggerOk')) return;
    const has = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'processEssayInbox'; });
    if (!has) installEssayTrigger_();
    cache.put('essayTriggerOk', '1', 21600);
  } catch (e) {
    Logger.log('서술형 트리거 확인 실패: ' + e.message);
  }
}

/** 수신함 트리거 설치 (installTriggers 에서도 불러요) */
function installEssayTrigger_() {
  let removed = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'processEssayInbox') { ScriptApp.deleteTrigger(t); removed++; }
  });
  ScriptApp.newTrigger('processEssayInbox').timeBased().everyMinutes(10).create();
  Logger.log('✅ 서술형 첨삭 수신함 확인: 10분마다 (기존 ' + removed + '개 교체)');
}
