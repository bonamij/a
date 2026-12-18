const GEMINI_API_KEY = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');

// 2026-09-15: doGet / doPost 는 Router.js 로 옮겼어요.
// (인증, 새 저장 구조(Store.js), 옛 버전 앱 호환을 한곳에서 처리)

// 2026-08-19 수정: 사진분석(시험지)이랑 텍스트전용 작업(개념문제 생성, AI 학습 리포트)이
// 그동안 전부 'gemini-flash-latest' 모델 하나로만 호출돼서, 무료 등급 쿼터(모델별로 따로
// 배정됨)를 전부 같이 나눠 쓰고 있었어요. 그래서 개념문제 생성을 많이 돌리면 AI 리포트도
// 같이 막히고, 그 반대도 마찬가지였어요.
// 이제 model 파라미터를 추가해서, 텍스트전용 작업은 'gemini-flash-lite-latest'라는 다른
// 모델(무료 등급에서 분당/일일 요청 한도가 더 넉넉한 편)로 보내서 별도의 쿼터를 쓰게 했어요.
// 사진분석(handleAnalyzeExam)은 기존처럼 model 인자를 안 넘기면 그대로 'gemini-flash-latest'를 써요.
// opts.budgetMs: 이 안에서만 재시도해요. 안 주면 예전처럼 시간을 안 봐요.
// (상담일지처럼 한 번 요청이 오래 걸리는 기능은, 재시도하다 서버 6분 한계를
//  넘겨버리면 아무 답도 못 받아요. 그래서 시간을 재면서 멈춥니다. 2026-12-18)
function callGeminiWithRetry(payload, maxAttempts, model, opts) {
  maxAttempts = maxAttempts || 4;
  model = model || 'gemini-flash-latest';
  opts = opts || {};
  const budgetMs = opts.budgetMs || 0;
  const startedAt = Date.now();
  let response;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    response = UrlFetchApp.fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + GEMINI_API_KEY,
      {
        method: 'post',
        contentType: 'application/json',
        payload: JSON.stringify(payload),
        muteHttpExceptions: true
      }
    );

    const code = response.getResponseCode();

    if (code === 200) {
      return response;
    }

    // 2026-08-19 수정: 429여도 "하루 한도(RPD) 자체가 소진"된 경우엔 아무리 기다렸다
    // 재시도해도 절대 성공하지 않아요(자정 리셋 전까지). 그런데도 예전 로직은 이 경우에도
    // 매번 더 길게 기다리며 최대 4번씩 재시도해서, 스크립트 실행시간만 낭비하고 있었어요.
    // 응답 본문에 "PerDay"가 들어있으면(하루 한도 초과 표시) 바로 포기해서 시간을 아껴요.
    if (code === 429) {
      let bodyText = '';
      try { bodyText = response.getContentText(); } catch (e) {}
      if (bodyText.indexOf('PerDay') !== -1) {
        return response; // 하루 한도 소진 - 재시도 없이 바로 반환
      }
    }

    if ((code === 503 || code === 429) && attempt < maxAttempts) {
      const wait = attempt * 8000; // 429(쿼터 초과) 때 더 넉넉하게 기다리도록 늘림
      // 기다렸다 또 보낼 시간이 없으면 지금 가진 응답으로 끝내요
      if (budgetMs && (Date.now() - startedAt + wait) > budgetMs) return response;
      Utilities.sleep(wait);
      continue;
    }

    return response;
  }

  return response;
}

// 429 응답이 "하루 한도(RPD) 소진"인지 판별하는 헬퍼 (스크립트 여러 곳에서 재사용)
function isGeminiDailyQuotaExhausted_(response) {
  try {
    if (!response || typeof response.getResponseCode !== 'function') return false;
    if (response.getResponseCode() !== 429) return false;
    const text = response.getContentText();
    return text.indexOf('PerDay') !== -1 || text.indexOf('generate_content_free_tier_requests') !== -1;
  } catch (e) {
    return false;
  }
}

function handleAnalyzeExam(body) {
  // 2026-09-17: 학부모 문자용 분석(range·analysis·supplement 등) 추가. 기존 필드는 옛 화면을 위해 그대로 유지
  const ctx = [];
  if (body.studentName) ctx.push('학생 이름: ' + String(body.studentName).slice(0, 20));
  if (body.grade) ctx.push('학년: ' + String(body.grade).slice(0, 10));
  if (body.date) ctx.push('시험 날짜: ' + String(body.date).slice(0, 10));
  const prompt = '다음은 수학학원 데일리 테스트를 선생님이 채점한 시험지(또는 채점 결과지) 사진이야 (여러 장이면 같은 시험의 연속된 페이지야).\n' +
    (ctx.length ? ctx.join(' / ') + '\n' : '') +
    '\n[채점 표시 읽는 법]\n' +
    '- 문항 번호 위의 동그라미(○)·V체크는 정답, 빗금(/)·X·별표·세모는 오답으로 봐. 빨간 펜 표시를 우선으로 봐.\n' +
    '- 채점 결과지(표 형식)라면 O/X 칸을 그대로 읽어.\n' +
    '- 표시가 애매한 문항은 추측하지 말고 uncertainNumbers에 넣어.\n' +
    '- 틀린 문항은 문제 내용을 보고 어떤 유형인지(예: "분모가 다른 분수의 덧셈", "일차방정식 활용-거리·속력") 짧게 판단해.\n' +
    '\n아래 JSON 형식으로만 답변해줘. 다른 설명이나 인사말, 코드블록 표시(```) 없이 순수 JSON만 출력해줘.\n' +
    '{\n' +
    '  "examName": "시험명 (사진에서 유추, 모르면 빈 문자열)",\n' +
    '  "range": "오늘 시험범위를 교과 단원명으로 짧게 (예: 중2 일차함수 - 기울기와 y절편)",\n' +
    '  "totalQuestions": 전체문항수(숫자),\n' +
    '  "correctCount": 맞은개수(숫자),\n' +
    '  "score": 100점 만점 기준 점수(숫자),\n' +
    '  "wrongNumbers": [틀린 문항 번호들의 배열(숫자)],\n' +
    '  "uncertainNumbers": [채점 표시가 애매한 문항 번호 배열, 없으면 []],\n' +
    '  "unit": "시험범위 단원 (range와 같아도 됨)",\n' +
    '  "strengths": "잘한 부분 한 구절 (예: 기울기 구하기는 모두 정확)",\n' +
    '  "weakTypes": [{"numbers": [틀린 번호들], "type": "약한 유형 이름"}],\n' +
    '  "causeGuess": "예상 오답 원인, 다음 중 하나로: 단순 계산실수 / 개념 이해 부족 / 응용력 부족 / 시간 부족",\n' +
    '  "analysis": "학부모 문자용 분석 1~2문장. 잘한 점 → 약했던 유형(번호 포함)과 그 이유 순서. 예: 기울기 구하기는 안정적이었지만, y절편을 이용해 식을 세우는 문제(12·15번)에서 부호 실수가 있었습니다.",\n' +
    '  "supplement": "학부모 문자용 보완 내용 1문장. 약한 유형에 맞춰 수업에서 어떻게 채웠는지 구체적으로. 예: 틀린 문제는 수업 중 오답 풀이로 부호 처리 과정을 다시 짚었고, 같은 유형 3문제를 더 풀며 확인했습니다. 다 맞았으면 다음 단계 준비 내용으로.",\n' +
    '  "teacherComment": "학부모님께 전달할 수 있는 자연스러운 한국어 문장 3~4문장. 오늘 다룬 단원/내용, 잘한 점과 부족했던 점, 앞으로의 보완 계획을 순서대로 포함. 따뜻한 선생님 말투로 작성."\n' +
    '}\n' +
    '\n[문장 규칙] 학원 수학 선생님이 학부모님께 보내는 존댓말(~했습니다). 과장·감탄 남발 금지, 담백하고 구체적으로. 학생을 탓하지 말 것. 문제 문장을 그대로 베끼지 말 것. 이모지 쓰지 말 것. 학생 이름은 analysis·supplement에 넣지 말 것.';


  const images = body.images || (body.image ? [{ data: body.image, mimeType: body.mimeType }] : []);

  if (images.length === 0) {
    return ContentService.createTextOutput(JSON.stringify({ error: '사진이 전달되지 않았어요.' }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  const parts = [{ text: prompt }];
  images.forEach(img => {
    parts.push({ inline_data: { mime_type: img.mimeType, data: img.data } });
  });

  const payload = {
    contents: [{ parts: parts }],
    generationConfig: {
      maxOutputTokens: 8192,
      thinkingConfig: { thinkingBudget: 0 }
    }
  };

  const response = callGeminiWithRetry(payload, 4);
  const responseCode = response.getResponseCode();
  const rawText = response.getContentText();

  if (responseCode !== 200) {
    return ContentService.createTextOutput(JSON.stringify({ error: 'AI 서버 오류 (코드 ' + responseCode + '): ' + rawText.slice(0, 400) }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  let analysisText = '';
  try {
    const result = JSON.parse(rawText);
    analysisText = result.candidates[0].content.parts[0].text;
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ error: 'AI 응답을 읽는 데 실패했어요. 원문: ' + rawText.slice(0, 400) }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  const jsonMatch = analysisText.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    return ContentService.createTextOutput(JSON.stringify({ error: 'AI 응답에서 JSON을 못 찾았어요. AI 원문: ' + analysisText.slice(0, 400) }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  try {
    JSON.parse(jsonMatch[0]);
  } catch (parseErr) {
    return ContentService.createTextOutput(JSON.stringify({ error: 'JSON 해석 실패. AI 원문 일부: ' + jsonMatch[0].slice(0, 400) }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  return ContentService.createTextOutput(jsonMatch[0])
    .setMimeType(ContentService.MimeType.JSON);
}

function getDataSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName('Data');
  if (!sheet) sheet = ss.insertSheet('Data');
  return sheet;
}

function updateAttendanceSheets(ss, data) {
  const students = data.students || [];
  const records = data.attendanceRecords || [];
  if (students.length === 0) return;

  const months = {};
  records.forEach(r => {
    const month = r.date.slice(0, 7);
    if (!months[month]) months[month] = {};
    if (!months[month][r.studentId]) months[month][r.studentId] = {};

    let cellValue = r.status;
    if (r.status === '결석' && r.makeupDate) {
      const mk = r.makeupDate.split('-');
      const mkLabel = Number(mk[1]) + '/' + Number(mk[2]);
      cellValue = r.makeupDone ? ('결석(보강완료 ' + mkLabel + ')') : ('결석(보강예정 ' + mkLabel + ')');
    } else if (r.status === '결석') {
      cellValue = '결석(보강필요)';
    }

    months[month][r.studentId][r.date] = cellValue;
  });

  Object.keys(months).sort().forEach(month => {
    const sheetName = '출결_' + month;
    let sheet = ss.getSheetByName(sheetName);
    if (!sheet) sheet = ss.insertSheet(sheetName);
    sheet.clear();

    const parts = month.split('-').map(Number);
    const year = parts[0], mon = parts[1];
    const daysInMonth = new Date(year, mon, 0).getDate();

    const header = ['이름'];
    for (let d = 1; d <= daysInMonth; d++) header.push(d);
    sheet.getRange(1, 1, 1, header.length).setValues([header]);
    sheet.getRange(1, 1, 1, header.length).setFontWeight('bold').setBackground('#F2701C').setFontColor('#FFFFFF');

    const rows = students.map(s => {
      const row = [s.name];
      const rec = months[month][s.id] || {};
      for (let d = 1; d <= daysInMonth; d++) {
        const dateStr = year + '-' + String(mon).padStart(2, '0') + '-' + String(d).padStart(2, '0');
        row.push(rec[dateStr] || '');
      }
      return row;
    });

    if (rows.length) {
      sheet.getRange(2, 1, rows.length, header.length).setValues(rows);
    }

    sheet.setFrozenRows(1);
    sheet.setFrozenColumns(1);
  });
}

/* =========================================================
   ① 서비스 계정 키 (아래 중괄호 안에 다운받은 JSON 파일 내용을 통째로 붙여넣으세요)
========================================================= */
// 🔐 2026-09-15: 서비스 계정 키를 코드에 직접 두지 않고 스크립트 속성에서 불러와요.
// (스크립트 속성 FCM_SERVICE_ACCOUNT_JSON 에 다운받은 JSON 내용을 통째로 넣어두세요)
const SERVICE_ACCOUNT_KEY_JSON = (function () {
  const raw = PropertiesService.getScriptProperties().getProperty('FCM_SERVICE_ACCOUNT_JSON');
  if (!raw) return { private_key: '', client_email: '' };
  try { return JSON.parse(raw); } catch (e) { return { private_key: '', client_email: '' }; }
})();
const FIREBASE_PROJECT_ID = 'im-math';

function getFcmAccessToken_() {
  const service = OAuth2.createService('FCM')
    .setTokenUrl('https://oauth2.googleapis.com/token')
    .setPrivateKey(SERVICE_ACCOUNT_KEY_JSON.private_key)
    .setIssuer(SERVICE_ACCOUNT_KEY_JSON.client_email)
    .setPropertyStore(PropertiesService.getScriptProperties())
    .setScope('https://www.googleapis.com/auth/firebase.messaging');
  if (!service.hasAccess()) throw new Error('FCM 인증 실패: ' + service.getLastError());
  return service.getAccessToken();
}

function sendPushToTokens(tokens, title, body, url) {
  if (!tokens || tokens.length === 0) return;
  // 🧪 테스트용 시트 사본에서는 스크립트 속성 PUSH_DISABLED=true 로 실제 알림 발송을 막아요
  if (PropertiesService.getScriptProperties().getProperty('PUSH_DISABLED') === 'true') {
    Logger.log('[알림 꺼짐] ' + title + ' → 토큰 ' + tokens.length + '개 (PUSH_DISABLED)');
    return;
  }
  const accessToken = getFcmAccessToken_();
  tokens.forEach(function (token) {
    const payload = {
      message: {
        token: token,
        notification: { title: title, body: body },
        data: { url: url || './' },
        webpush: { fcm_options: { link: url || './' } }
      }
    };
    const res = UrlFetchApp.fetch(
      'https://fcm.googleapis.com/v1/projects/' + FIREBASE_PROJECT_ID + '/messages:send',
      {
        method: 'post',
        contentType: 'application/json',
        headers: { Authorization: 'Bearer ' + accessToken },
        payload: JSON.stringify(payload),
        muteHttpExceptions: true
      }
    );
    console.log('FCM 응답:', res.getResponseCode(), res.getContentText());
  });
}

/* =========================================================
   ② 테스트 발송용 함수 — 이것만 실행하면 돼요
   (구글시트에 저장된 첫 번째 알림 토큰을 자동으로 찾아서 테스트 알림을 보내요)
========================================================= */
function testSendPush() {
  const sheet = getDataSheet();
  const json = sheet.getRange('A1').getValue() || '{}';
  const data = JSON.parse(json);

 let tokens = [...(data.adminPushTokens || [])];
(data.students || []).forEach(function (s) {
  if (s.pushTokens && s.pushTokens.length) tokens = tokens.concat(s.pushTokens);
});
tokens = [...new Set(tokens)];

if (tokens.length === 0) {
  console.log('❌ 저장된 알림 토큰이 없어요. 먼저 관리자 앱이나 학부모 포털에서 "알림 받기"를 눌러주세요.');
  return;
}

console.log('찾은 토큰들:', tokens);
sendPushToTokens(tokens, '🔔 테스트 알림', '이 알림이 보이면 성공이에요!', './');
  console.log('✅ 발송 시도 완료! 핸드폰/브라우저를 확인해보세요.');
}
function notifyNewHomework_(oldData, newData) {
  const oldIds = new Set((oldData.homeworkAssignments || []).map(function (a) { return a.id; }));
  const list = newData.homeworkAssignments || [];
  Logger.log('[숙제알림] 기존 ' + oldIds.size + '개, 지금 ' + list.length + '개');

  list.forEach(function (a) {
    if (oldIds.has(a.id)) return;
    Logger.log('[숙제알림] 새 숙제 발견: id=' + a.id + ' text=' + a.text);

    let targets = [];
    if (a.target && a.target.type === 'class') {
      targets = (newData.students || []).filter(function (s) { return s.className === a.target.className; });
    } else if (a.target && a.target.type === 'individual') {
      targets = (newData.students || []).filter(function (s) { return a.target.studentIds.indexOf(s.id) !== -1; });
    }
    Logger.log('[숙제알림] 대상 학생 ' + targets.length + '명: ' + targets.map(function (s) { return s.name; }).join(','));

    targets.forEach(function (s) {
      Logger.log('[숙제알림] ' + s.name + ' 토큰 개수: ' + ((s.pushTokens || []).length));
      sendPushToTokens(s.pushTokens, '📔 새 숙제가 도착했어요', a.text, './parent_portal.html');
    });
  });
}

function notifyNewGeneralMakeup_(oldData, newData) {
  const oldIds = new Set((oldData.generalMakeups || []).map(function (r) { return r.id; }));
  const list = newData.generalMakeups || [];
  Logger.log('[보강알림] 기존 ' + oldIds.size + '개, 지금 ' + list.length + '개');

  list.forEach(function (r) {
    if (oldIds.has(r.id)) return;
    Logger.log('[보강알림] 새 보강 발견: id=' + r.id);

    let targets = [];
    if (r.target && r.target.type === 'class') {
      targets = (newData.students || []).filter(function (s) { return s.className === r.target.className; });
    } else if (r.target && r.target.type === 'individual') {
      targets = (newData.students || []).filter(function (s) { return r.target.studentIds.indexOf(s.id) !== -1; });
    }
    Logger.log('[보강알림] 대상 학생 ' + targets.length + '명');

    targets.forEach(function (s) {
      sendPushToTokens(s.pushTokens, '🗓️ 보강 일정이 등록됐어요', r.date + (r.reason ? ' · ' + r.reason : ''), './parent_portal.html');
    });
  });
}

function notifyNewParentMessage_(oldData, newData) {
  const oldCount = (oldData.parentMessages || []).length;
  const newMessages = (newData.parentMessages || []).slice(oldCount);
  Logger.log('[메시지알림] 기존 ' + oldCount + '개, 새 메시지 ' + newMessages.length + '개');
  if (newMessages.length === 0) return;

  Logger.log('[메시지알림] 원장님 토큰 개수: ' + ((newData.adminPushTokens || []).length));
  sendPushToTokens(
    newData.adminPushTokens,
    '💬 학부모 메시지가 도착했어요',
    newMessages.map(function (m) { return m.studentName + ': ' + m.message; }).join(' / '),
    './imm_academy_system.html'
  );
}

/* =========================================================
   🧠 AI 학습 성향 분석 리포트 생성
   - 기존 GEMINI_API_KEY / callGeminiWithRetry() 를 그대로 재사용해요.
   - 사진 없이 텍스트만 보내서 리포트 JSON을 받아옵니다.
   - 이 함수는 시트에 아무것도 저장하지 않아요 (읽기 전용 AI 호출).
     생성된 리포트를 실제로 저장하는 건 관리자 앱의 기존 자동 동기화
     (syncToSheet)가 담당해요 — 다른 데이터랑 똑같은 방식.
========================================================= */
function handleGenerateLearningReport(body) {
  const student = body.student || {};
  const auto = body.auto || {};
  const manual = body.manual || {};

  const systemPrompt = '당신은 수학학원의 AI 학습 성향 분석 코치입니다. 주어진 학생 데이터를 바탕으로 학습 성향 코칭 리포트를 작성합니다.\n' +
    '반드시 순수 JSON 객체 하나만 반환하세요. 코드블록 표시(백틱)나 설명 문구 없이 JSON만 출력합니다.\n' +
    'JSON 스키마:\n' +
    '{\n' +
    '  "profile": [ {"type": "성향유형명(2~4자, 예: 반복형/안정추구형/불안형/의존형/감각형/도전형/분석형 등 상황에 맞게)", "percent": 정수} ... 5개, percent 합계는 정확히 100 ],\n' +
    '  "strengths": ["학습 강점 문장", ... 3~4개, 각 60~110자],\n' +
    '  "risks": ["주의/위험 요소 문장", ... 3~5개, 각 60~110자],\n' +
    '  "analysis": "전문가 종합 분석. 3~4개 문단을 \\n\\n으로 구분한 하나의 문자열. 각 문단 2~4문장. 데이터에 근거해 구체적으로.",\n' +
    '  "solutions": {\n' +
    '    "복습방법": "구체적 실행 방법 2~3문장",\n' +
    '    "암기방법": "구체적 실행 방법 2~3문장",\n' +
    '    "학습루틴": "구체적 실행 방법 2~3문장",\n' +
    '    "집중력향상": "구체적 실행 방법 2~3문장"\n' +
    '  },\n' +
    '  "parentGuide": ["학부모용 코칭 팁 문장", ... 정확히 3개, 각 60~120자],\n' +
    '  "internalScript": "학원 원장님/강사가 학부모 상담 시 참고할 톤의 요약 스크립트 문단, 150~250자"\n' +
    '}\n' +
    '어조는 따뜻하지만 전문적이고 구체적으로, 실제 학원 상담 리포트처럼 작성하세요. 반드시 위 스키마의 키 이름을 정확히 지키세요.';

  const userPrompt = '다음은 한 학생의 학습 데이터입니다.\n\n' +
    '[기본 정보]\n' +
    '이름: ' + (student.name || '') + ' / 학년: ' + (student.grade || '') + ' / 학교: ' + (student.school || '') + ' / 반: ' + (student.className || '') + '\n\n' +
    '[개념퀴즈 시스템 자동 연동 데이터]\n' +
    '- 최근 오답률: ' + (auto.wrongRatePct != null ? auto.wrongRatePct + '%' : '기록 없음') + '\n' +
    '- 학습 참여 진도율(최근 30일 제출일 비율): ' + (auto.progressRatePct != null ? auto.progressRatePct + '%' : '기록 없음') + '\n' +
    '- 주간 목표 달성: ' + (auto.weeklyGoal != null ? (auto.weeklyCount + '/' + auto.weeklyGoal) : '기록 없음') + '\n' +
    '- 데일리 테스트 평균(최근 ' + (auto.dailyTestCount || 0) + '회): ' + (auto.dailyTestAvg != null ? auto.dailyTestAvg + '점' : '기록 없음') + '\n' +
    '- 데일리 테스트 추세: ' + (auto.dailyTestTrend || '기록 없음') + '\n' +
    '- 교재 진도: ' + (auto.progressText || '기록 없음') + '\n\n' +
    '[수업 관찰 보완 입력 (선생님 체크)]\n' +
    '- 숙제 제출 속도: ' + (manual.hwSpeed || '입력 없음') + '\n' +
    '- 수업 집중도: ' + (manual.focus || '입력 없음') + '\n' +
    '- 발표·질문 참여도: ' + (manual.participation || '입력 없음') + '\n' +
    '- 실수 후 반응: ' + (manual.mistakeReaction || '입력 없음') + '\n' +
    '- 학습 스트레스 여부: ' + (manual.stress || '입력 없음') + '\n\n' +
    '위 데이터를 바탕으로 스키마에 맞는 JSON 리포트를 작성해주세요.';

  const payload = {
    contents: [{ parts: [{ text: systemPrompt + '\n\n' + userPrompt }] }],
    generationConfig: { temperature: 0.6, maxOutputTokens: 8192 }
  };

  try {
    // 2026-08-19 수정: 개념문제 자동생성 스크립트와 같은 모델('gemini-flash-latest')을 같이
    // 쓰면 그쪽에서 쿼터를 많이 쓸 때 리포트 생성도 같이 막혀요. 그래서 리포트처럼 사진 없는
    // 텍스트 전용 작업은 별도 쿼터를 쓰는 'gemini-flash-lite-latest' 모델로 보내요.
    const rawResponse = callGeminiWithRetry(payload, 4, 'gemini-flash-lite-latest');
    const responseCode = rawResponse.getResponseCode();
    const rawText = rawResponse.getContentText();

    if (responseCode !== 200) {
      const friendlyMsg = isGeminiDailyQuotaExhausted_(rawResponse)
        ? 'AI 무료 사용량(하루 한도)이 오늘 다 소진됐어요. 태평양시간 자정(한국시간 오후 4~5시경) 이후 초기화되니 그때 다시 시도해주세요.'
        : 'AI 서버 오류 (코드 ' + responseCode + '): ' + rawText.slice(0, 400);
      return ContentService.createTextOutput(JSON.stringify({ error: friendlyMsg }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    let analysisText = '';
    try {
      const result = JSON.parse(rawText);
      analysisText = result.candidates[0].content.parts[0].text;
    } catch (err) {
      return ContentService.createTextOutput(JSON.stringify({ error: 'AI 응답을 읽는 데 실패했어요. 원문: ' + rawText.slice(0, 400) }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    const jsonMatch = analysisText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return ContentService.createTextOutput(JSON.stringify({ error: 'AI 응답에서 JSON을 못 찾았어요. AI 원문: ' + analysisText.slice(0, 400) }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    try {
      JSON.parse(jsonMatch[0]);
    } catch (parseErr) {
      return ContentService.createTextOutput(JSON.stringify({ error: 'JSON 해석 실패. AI 원문 일부: ' + jsonMatch[0].slice(0, 400) }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    return ContentService.createTextOutput(jsonMatch[0])
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ error: 'AI 리포트 생성 중 오류: ' + err.message }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

/* =========================================================
   ⏰ 선생님 폰으로 "출석 체크하셨어요?" 알림
   오후 4시 ~ 8시 사이 한 시간마다 (installTriggers 가 만들어요)
   - 오늘 수업이 있는 날에만 보내요 (반 이름의 요일로 판단)
   - 다 찍었으면 더 안 보내요
========================================================= */

const DOW_CHARS_ = ['일', '월', '화', '수', '목', '금', '토'];

/** "화금중2" 같은 반 이름에서 요일을 읽어요. 요일 글자가 없으면 빈 배열이에요. */
function classDaysOf_(className) {
  const name = String(className || '');
  const days = [];
  DOW_CHARS_.forEach(function (ch, i) { if (name.indexOf(ch) >= 0) days.push(i); });
  return days;
}

function sendAttendanceReminders() {
  const snap = snapshot_();
  const tokens = (snap.sets.adminPushTokens || []).slice();
  if (!tokens.length) {
    Logger.log('[출석알림] 원장님 알림 토큰이 없어요. 관리자 앱에서 "알림 받기"를 먼저 눌러주세요.');
    return;
  }

  const kstNow = new Date(Date.now() + 9 * 3600 * 1000);
  const todayKst = kstNow.toISOString().slice(0, 10);
  const dow = kstNow.getUTCDay();

  const students = (snap.arrays.students || []).filter(function (s) { return !s.withdrawDate; });

  // 오늘 수업이 있는 반이 하나라도 있어야 보내요 (수요일·일요일엔 안 울려요)
  const classMeetsToday = students.some(function (s) {
    const days = classDaysOf_(s.className);
    return days.length > 0 && days.indexOf(dow) >= 0;
  });
  if (!classMeetsToday) {
    Logger.log('[출석알림] 오늘(' + DOW_CHARS_[dow] + '요일)은 수업이 있는 반이 없어요. 안 보냈어요.');
    return;
  }

  // 오늘 올 학생 = 요일이 맞는 반 + 반 이름이 없는 학생(초등부 등)
  const comingToday = students.filter(function (s) {
    const days = classDaysOf_(s.className);
    return days.length === 0 || days.indexOf(dow) >= 0;
  });

  const recorded = {};
  (snap.arrays.attendanceRecords || []).forEach(function (r) {
    if (r.date === todayKst) recorded[String(r.studentId)] = true;
  });
  const missing = comingToday.filter(function (s) { return !recorded[String(s.id)]; });

  if (!missing.length) {
    Logger.log('[출석알림] 오늘 ' + comingToday.length + '명 다 찍으셨어요. 안 보냈어요.');
    return;
  }

  const names = missing.map(function (s) { return s.name; });
  const shown = names.slice(0, 4).join(', ') + (names.length > 4 ? ' 외 ' + (names.length - 4) + '명' : '');
  sendPushToTokens(
    tokens,
    '✅ 출석 체크하셨어요?',
    names.length + '명 아직 안 찍었어요 — ' + shown + ' (앱에서 "모두 출석" 한 번이면 끝나요)',
    './imm_academy_system.html'
  );
  Logger.log('[출석알림] ' + names.length + '명 안 찍음 → 알림 보냄: ' + names.join(', '));
}

/** 편집기에서 바로 눌러 확인하는 용도 (지금 시각 기준으로 한 번 보내요) */
function testAttendanceReminder() {
  sendAttendanceReminders();
}
