/**
 * 📞 상담일지 (2026-12-18)
 *
 * 상담 끝나고 녹음 파일을 올리거나, 통화 요약을 붙여넣거나, 말한 걸 받아쓴 글을 주면
 * AI가 상담일지 틀로 정리해 줍니다. 저장은 원장님이 보고 고친 뒤에 해요.
 *
 * 만들기만 하고 저장은 안 해요 — 저장은 관리자 앱이 평소 쓰는 adminCommit으로 갑니다.
 */

const COUNSEL = {
  MODEL: 'gemini-flash-latest',   // 소리를 들어야 해서 lite 말고 일반 모델
  // 위 모델이 붐벼서 503을 뱉을 때 넘어갈 곳. 쿼터가 따로 잡혀 있어서 같이 막히지 않아요.
  // 소리는 못 들으니, 글만 줬을 때만 씁니다. (2026-12-18)
  FALLBACK_MODEL: 'gemini-flash-lite-latest',
  // 약 9MB 녹음까지. 이보다 키워도 소용없어요 — Gemini가 글 속에 끼워 보낸 소리는
  // 요청 전체 20MB까지만 받습니다. 25분 녹음(20~30MB)은 애초에 이 길로 못 가요.
  // 그래서 긴 상담은 폰의 요약·대본을 글로 붙여넣는 쪽으로 안내합니다. (2026-12-18)
  MAX_AUDIO_B64: 12 * 1024 * 1024,
  OK_AUDIO: ['audio/mp3', 'audio/mpeg', 'audio/mp4', 'audio/m4a', 'audio/x-m4a',
             'audio/aac', 'audio/wav', 'audio/webm', 'audio/ogg', 'audio/amr', 'audio/3gpp']
};

function counselPrompt_(opts) {
  const who = opts.studentName ? (opts.studentName + ' 학생') : '한 학생';
  return [
    '너는 수학학원 원장님을 돕는 비서야. 아래는 ' + who + '의 학부모 상담 내용이야.',
    opts.hasAudio ? '(소리 파일로 줄게. 들어보고 정리해줘.)' : '',
    '이걸 상담일지로 정리해줘.',
    '',
    '규칙:',
    '- 원장님이 나중에 다시 읽고 바로 쓸 수 있게, 짧고 사실 위주로 써줘.',
    '- 준 내용에만 근거해서 써. 없는 말을 지어내지 마. 안 나온 항목은 빈 배열로 둬.',
    opts.hasTranscript ? '- [대본]은 폰이 통화 소리를 받아쓴 글이야. 발음이 뭉개진 데는 엉뚱한 말로 적혀 있으니, 말이 안 되는 대목은 앞뒤 맥락을 보고 고쳐 읽어줘.' : '',
    opts.hasTranscript ? '- 특히 학원에서 쓰는 말이 잘못 적혔으면 바로잡아줘: 연산북, 수력충전, 데일리 테스트, 단원 테스트, 총괄 테스트, 개념빈칸, 보강, 중간고사, 기말고사, 내신, 선행, 심화.' : '',
    opts.hasTranscript ? '- 그래도 무슨 말인지 모르겠는 대목은 지어내지 말고 빼줘. 어림짐작으로 채우면 안 돼.' : '',
    (opts.hasSummary && opts.hasTranscript) ? '- [요약]과 [대본]이 어긋나면 [대본]을 믿어. 대본이 말이 안 될 때만 [요약]을 따라줘.' : '',
    (opts.hasSummary && opts.hasTranscript) ? '- 날짜·숫자·약속한 일은 [대본]에서 찾아줘. [요약]에는 빠져 있을 때가 많아.' : '',
    '- "parentSaid"는 학부모가 말한 것(요청·걱정·질문).',
    '- "toldThem"은 원장님이 안내하거나 설명한 것.',
    '- "promises"는 하기로 약속한 일. 각각 {"text":"할 일", "due":"YYYY-MM-DD 또는 빈 문자열"}.',
    '  날짜가 "다음 주", "1월 둘째 주"처럼 말로 나오면 오늘(' + kstToday_() + ')을 기준으로 날짜를 계산해줘.',
    '- "nextTime"은 다음 상담 때 확인하면 좋을 것.',
    '- "internalNote"는 원장님만 볼 메모. 학부모의 분위기나 주의할 점을 한두 줄.',
    '- "minutes"는 상담 길이(분). 모르면 0.',
    '- "summary"는 한 줄 요약(30자 안쪽).',
    '',
    '다른 말 없이 아래 JSON 하나로만 답해줘:',
    '{"summary":"...", "minutes":0, "parentSaid":["..."], "toldThem":["..."],',
    ' "promises":[{"text":"...","due":""}], "nextTime":["..."], "internalNote":"..."}'
  ].filter(function (x) { return x; }).join('\n');
}

function counselLines_(v, max) {
  const arr = Array.isArray(v) ? v : (v ? [v] : []);
  return arr.map(function (x) { return String(x).trim(); })
    .filter(function (x) { return x; })
    .slice(0, max || 6);
}

/** 관리자 앱에서 부르는 요청 — 상담일지 초안을 만들어 돌려줘요 (저장은 안 해요) */
function adminCounselDraft_(body) {
  const summary = String(body.summary || '').trim();      // 폰 AI 통화 요약
  const transcript = String(body.transcript || '').trim(); // 폰 텍스트 변환 대본
  const text = String(body.text || '').trim();             // 예전 버전에서 오던 한 칸짜리 글
  const audio = body.audio || null;
  const parts = [];

  if (audio && audio.data) {
    const mime = String(audio.mimeType || '').toLowerCase().split(';')[0];
    if (COUNSEL.OK_AUDIO.indexOf(mime) < 0) {
      throw storeError_('BAD_INPUT', '이 소리 형식은 읽지 못해요 (' + (mime || '알 수 없음') + '). m4a, mp3, wav로 올려주세요.');
    }
    if (String(audio.data).length > COUNSEL.MAX_AUDIO_B64) {
      throw storeError_('TOO_BIG', '녹음이 너무 길어요(15분 넘음). 폰의 통화 요약과 텍스트 변환 대본을 붙여넣어 주세요 — 그게 더 정확하고 빨라요.');
    }
    parts.push({ inlineData: { mimeType: mime, data: String(audio.data) } });
  } else if (!summary && !transcript && !text) {
    throw storeError_('BAD_INPUT', '통화 요약이나 대본을 붙여넣어 주세요.');
  }

  parts.push({ text: counselPrompt_({
    studentName: body.studentName,
    hasAudio: !!(audio && audio.data),
    hasSummary: !!summary,
    hasTranscript: !!transcript
  }) });
  if (summary) parts.push({ text: '\n[요약] — 폰이 통화를 듣고 짧게 줄인 글\n' + summary });
  if (transcript) parts.push({ text: '\n[대본] — 폰이 통화를 받아쓴 글 (잘못 적힌 말이 섞여 있음)\n' + transcript });
  if (text) parts.push({ text: '\n[상담 내용]\n' + text });

  const payload = {
    contents: [{ parts: parts }],
    generationConfig: { temperature: 0.3, maxOutputTokens: 4096 }
  };

  const codeOf = function (r) {
    return (r && typeof r.getResponseCode === 'function') ? r.getResponseCode() : 200;
  };

  // 1차: 제대로 된 모델로 네 번까지. (앱은 4분을 기다리니 150초 안에서만)
  let raw = callGeminiWithRetry(payload, 4, COUNSEL.MODEL, { budgetMs: 150000 });
  let code = codeOf(raw);

  // 2차: 그래도 붐비면 다른 모델로. 소리는 못 들으니 글만 줬을 때만.
  if (code === 503 && !(audio && audio.data)) {
    const second = callGeminiWithRetry(payload, 2, COUNSEL.FALLBACK_MODEL, { budgetMs: 60000 });
    if (codeOf(second) === 200) { raw = second; code = 200; }
  }

  if (code !== 200) {
    if (typeof isGeminiDailyQuotaExhausted_ === 'function' && isGeminiDailyQuotaExhausted_(raw)) {
      throw storeError_('AI_BUSY', 'AI 하루 사용량을 다 썼어요. 내일 다시 해주세요.');
    }
    if (code === 503) {
      throw storeError_('AI_BUSY', '구글 AI 서버가 지금 붐벼요. 1~2분 뒤에 ✨ 버튼을 다시 눌러주세요. (붙여넣은 글은 그대로 있어요)');
    }
    if (code === 429) {
      throw storeError_('AI_BUSY', 'AI를 너무 빨리 여러 번 불렀어요. 잠시 뒤에 다시 눌러주세요.');
    }
    let msg = '';
    try { msg = raw.getContentText(); } catch (e) {}
    throw storeError_('AI_BUSY', 'AI 서버 오류 ' + code + ': ' + String(msg).slice(0, 120));
  }

  const out = extractGeminiResponseText_(raw);
  const match = String(out || '').match(/\{[\s\S]*\}/);
  if (!match) throw storeError_('AI_BUSY', 'AI 답을 알아보지 못했어요. 다시 해주세요.');

  let parsed;
  try { parsed = JSON.parse(match[0]); }
  catch (e) { throw storeError_('AI_BUSY', 'AI 답을 알아보지 못했어요. 다시 해주세요.'); }

  const promises = (Array.isArray(parsed.promises) ? parsed.promises : [])
    .slice(0, 8)
    .map(function (p) {
      const t = String((p && p.text) || '').trim();
      if (!t) return null;
      const due = String((p && p.due) || '').trim();
      return { text: t, due: /^\d{4}-\d{2}-\d{2}$/.test(due) ? due : '', done: false };
    })
    .filter(function (p) { return p; });

  return {
    ok: true,
    draft: {
      date: kstToday_(),
      summary: String(parsed.summary || '').trim().slice(0, 60),
      minutes: Math.max(0, Math.min(600, Number(parsed.minutes) || 0)),
      parentSaid: counselLines_(parsed.parentSaid),
      toldThem: counselLines_(parsed.toldThem),
      promises: promises,
      nextTime: counselLines_(parsed.nextTime),
      internalNote: String(parsed.internalNote || '').trim().slice(0, 500)
    }
  };
}
