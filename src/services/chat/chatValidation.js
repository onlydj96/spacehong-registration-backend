/**
 * /api/chat 요청 검증 — 길이 제한과 대화 기록 정리
 *
 * 대화 기록은 브라우저가 보낸 것이므로 믿지 않는다: 역할·길이를 확인하고 최근 몇 개만 쓴다.
 * (MVP 는 서버에 대화를 저장하지 않는다. 기록을 조작해도 도구가 없어 할 수 있는 일은 답변 문구뿐이다)
 */

export const CHAT_LIMITS = {
  message: 500,
  historyItems: 8,
  historyItemChars: 2000,
  sessionId: 64,
  page: 120,
};

const SESSION_ID = /^[A-Za-z0-9-]{8,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 역할이 맞고 내용이 있는 항목만, 사용자 질문으로 시작하고, 마지막이 답변이 되도록 정리 */
export function normalizeHistory(raw) {
  if (!Array.isArray(raw)) return [];
  const items = raw
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({ role: m.role, content: m.content.trim().slice(0, CHAT_LIMITS.historyItemChars) }))
    .filter((m) => m.content.length > 0)
    .slice(-CHAT_LIMITS.historyItems);

  while (items.length && items[0].role !== 'user') items.shift();
  // 답을 받지 못한 마지막 질문은 버린다 (이번 질문과 연달아 사용자 메시지가 되지 않도록)
  while (items.length && items[items.length - 1].role !== 'assistant') items.pop();

  // 같은 역할이 연달아 오면 합친다
  const merged = [];
  for (const m of items) {
    const last = merged[merged.length - 1];
    if (last && last.role === m.role) last.content = `${last.content}\n\n${m.content}`;
    else merged.push({ ...m });
  }
  return merged;
}

/**
 * @returns {{ ok: true, value: { message, history, sessionId, lang, page } } | { ok: false, error: string }}
 */
export function parseChatRequest(body) {
  const message = typeof body?.message === 'string' ? body.message.trim() : '';
  if (!message) return { ok: false, error: '질문을 입력해 주세요.' };
  if (message.length > CHAT_LIMITS.message) {
    return { ok: false, error: `질문은 ${CHAT_LIMITS.message}자 이내로 입력해 주세요.` };
  }

  const sessionId = typeof body?.sessionId === 'string' && SESSION_ID.test(body.sessionId) ? body.sessionId : null;
  if (!sessionId) return { ok: false, error: '잘못된 요청입니다.' };

  return {
    ok: true,
    value: {
      message,
      history: normalizeHistory(body.history),
      sessionId,
      lang: body?.lang === 'en' ? 'en' : 'ko',
      page: typeof body?.page === 'string' ? body.page.slice(0, CHAT_LIMITS.page) : null,
    },
  };
}

export function parseFeedbackRequest(body) {
  const messageId = typeof body?.messageId === 'string' && UUID.test(body.messageId) ? body.messageId : null;
  const sessionId = typeof body?.sessionId === 'string' && SESSION_ID.test(body.sessionId) ? body.sessionId : null;
  const rating = body?.rating === 1 || body?.rating === -1 ? body.rating : null;
  if (!messageId || !sessionId || rating === null) return { ok: false, error: '잘못된 요청입니다.' };
  return { ok: true, value: { messageId, sessionId, rating } };
}
