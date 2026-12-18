/**
 * AI 오답 원인 분석 (2026-12-18)
 *
 * 개념빈칸에서 틀린 문제마다 "왜 틀렸는지 · 다시 볼 것 · 추가로 생각해볼 질문"을
 * AI가 써 줍니다. 학생이 결과 화면에서 바로 보고, 원장님도 관리자 앱에서 볼 수 있어요.
 *
 * - 점수 저장(parentSubmitQuiz)과는 따로 도는 요청이에요. AI가 느리거나 멈춰도
 *   점수는 이미 저장돼 있어서 아무것도 잃지 않아요.
 * - 한 번 만든 분석은 기록에 붙여 두고 다시 쓰기 때문에, 같은 시험을 여러 번 열어도
 *   AI를 다시 부르지 않아요.
 */

const WRONG_ANALYSIS = {
  MAX_ITEMS: 5,        // 한 번에 분석할 오답 수 (너무 많으면 응답이 잘려요)
  MODEL: 'gemini-flash-lite-latest'
};

/** 기록 하나에서 "아직 분석 안 된 오답" 문제들을 찾아요 */
function wrongItemsToExplain_(record, items) {
  const have = (record && record.wrongAnalysis) || {};
  const picks = (record && record.wrongPicks) || {};
  const byId = {};
  (items || []).forEach(function (it) { byId[String(it.id)] = it; });

  const out = [];
  ((record && record.wrongItemIds) || []).forEach(function (id) {
    const key = String(id);
    if (have[key]) return;
    const item = byId[key];
    if (!item || !Array.isArray(item.choices)) return;
    out.push({
      id: key,
      question: String(item.question || ''),
      unit: String(item.unit || ''),
      answer: String(item.choices[item.correctIndex] || ''),
      picked: String(picks[key] == null ? '' : picks[key]),
      choices: item.choices.map(function (c) { return String(c); })
    });
  });
  return out.slice(0, WRONG_ANALYSIS.MAX_ITEMS);
}

/** 초등 문제만 들어왔으면 말투를 초등에 맞춰요 */
function wrongAnalysisPrompt_(targets, grade) {
  const elementary = /^초/.test(String(grade || ''));
  const who = elementary ? '초등학생' : '중학생';
  const lines = targets.map(function (t, i) {
    return [
      (i + 1) + '번 (id: ' + t.id + ')',
      '- 단원: ' + (t.unit || '(없음)'),
      '- 문제: ' + t.question,
      '- 정답: ' + t.answer,
      '- 학생이 고른 답: ' + (t.picked || '(고르지 않음)'),
      '- 보기: ' + t.choices.join(' / ')
    ].join('\n');
  }).join('\n\n');

  return [
    '너는 ' + who + '을 가르치는 수학 선생님이야. 아래는 학생이 틀린 문제들이야.',
    '문제마다 왜 틀렸을지 짚어주고, 다시 볼 것과 생각해볼 질문을 만들어줘.',
    '',
    lines,
    '',
    '규칙:',
    '- 학생이 읽는 글이야. 다정한 존댓말로, 혼내지 말고 짧고 쉽게 써줘.',
    '- "cause"는 이 문제가 무엇을 묻는지와 어디서 어긋났는지 1~2줄.',
    '- "mistake"는 학생이 고른 답을 보고 짐작되는 실수 1~2개. 고른 답이 없으면 모르는 이유를 짚어줘.',
    '- "advice"는 다시 볼 개념이나 연습 방법 1~2개.',
    '- "followUps"는 이해했는지 확인할 짧은 질문 1~2개. 답은 쓰지 마.',
    elementary
      ? '- 중학교 용어(문자식, 방정식, 소인수분해 등)는 쓰지 마. 분수는 "3분의 2"처럼 말로 써도 돼.'
      : '- 수식은 간단히 써주고, 어려운 용어는 풀어서 설명해줘.',
    '',
    '다른 말 없이 아래 JSON 배열로만 답해줘:',
    '[{"id":"위의 id 그대로", "cause":["..."], "mistake":["..."], "advice":["..."], "followUps":["..."]}, ...]'
  ].join('\n');
}

/** AI를 불러서 { id: {cause, mistake, advice, followUps} } 를 돌려줘요 */
function generateWrongAnalysis_(targets, grade) {
  if (!targets.length) return {};

  const payload = {
    contents: [{ parts: [{ text: wrongAnalysisPrompt_(targets, grade) }] }],
    generationConfig: { temperature: 0.4, maxOutputTokens: 4096 }
  };
  const raw = callGeminiWithRetry(payload, 3, WRONG_ANALYSIS.MODEL);
  const code = (raw && typeof raw.getResponseCode === 'function') ? raw.getResponseCode() : 200;
  if (code !== 200) {
    if (typeof isGeminiDailyQuotaExhausted_ === 'function' && isGeminiDailyQuotaExhausted_(raw)) {
      throw storeError_('AI_BUSY', 'AI 하루 사용량을 다 썼어요. 내일 다시 보여드릴게요.');
    }
    throw storeError_('AI_BUSY', 'AI가 잠깐 바빠요. 조금 뒤에 다시 눌러주세요.');
  }

  const text = extractGeminiResponseText_(raw);
  const match = String(text || '').match(/\[[\s\S]*\]/);
  if (!match) throw storeError_('AI_BUSY', 'AI 답을 알아보지 못했어요. 다시 눌러주세요.');

  let parsed;
  try { parsed = JSON.parse(match[0]); }
  catch (e) { throw storeError_('AI_BUSY', 'AI 답을 알아보지 못했어요. 다시 눌러주세요.'); }

  const allowed = {};
  targets.forEach(function (t) { allowed[t.id] = true; });

  function lines(v) {
    const arr = Array.isArray(v) ? v : (v ? [v] : []);
    return arr.map(function (x) { return String(x).trim(); })
      .filter(function (x) { return x; })
      .slice(0, 3);
  }

  const out = {};
  (Array.isArray(parsed) ? parsed : []).forEach(function (row) {
    const id = String((row && row.id) || '');
    if (!allowed[id] || out[id]) return;
    const entry = {
      cause: lines(row.cause),
      mistake: lines(row.mistake),
      advice: lines(row.advice),
      followUps: lines(row.followUps)
    };
    if (entry.cause.length || entry.mistake.length || entry.advice.length) out[id] = entry;
  });
  return out;
}

/* ------------------------------ 포털 요청 ------------------------------ */

/**
 * 학생이 결과 화면에서 "왜 틀렸을까?"를 열면 불려요.
 * 이미 만들어 둔 게 있으면 AI를 안 부르고 그대로 돌려줘요.
 */
function parentExplainWrong_(body) {
  const snap = snapshot_();
  const session = parentSessionFromToken_(body.token, snap.arrays.students);
  const student = requireStudentAccess_(session.allowed, body.studentId);

  const recordId = String(body.recordId || '');
  const record = (snap.arrays.conceptTestRecords || []).find(function (r) {
    return String(r.id) === recordId && String(r.studentId) === String(student.id);
  });
  if (!record) throw storeError_('NOT_FOUND', '그 시험 기록을 찾지 못했어요.');

  const already = record.wrongAnalysis || {};
  const targets = wrongItemsToExplain_(record, snap.arrays.conceptBankItems);
  if (!targets.length) return { ok: true, analysis: already };

  const fresh = generateWrongAnalysis_(targets, student.grade);
  if (!Object.keys(fresh).length) return { ok: true, analysis: already };

  const merged = {};
  Object.keys(already).forEach(function (k) { merged[k] = already[k]; });
  Object.keys(fresh).forEach(function (k) { merged[k] = fresh[k]; });

  withLock_(function () {
    return commitOps_([{ op: 'patch', c: 'conceptTestRecords', id: recordId, set: { wrongAnalysis: merged } }], 'wrong-analysis');
  });

  return { ok: true, analysis: merged };
}
