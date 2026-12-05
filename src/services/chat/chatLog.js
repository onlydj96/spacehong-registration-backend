/**
 * 대화 로그 저장 (Supabase chat_messages) — 질문·답변·근거 조각·토큰 사용량·피드백
 *
 * - 저장 전에 전화번호·이메일·긴 숫자열(계좌·카드 등)을 가린다
 * - 테이블이 아직 없거나 저장이 실패해도 챗봇 응답에는 영향을 주지 않는다 (경고 로그만)
 * - 테이블·RLS 정의: supabase/chatbot.sql
 */
import { logger } from '../../middleware/logger.js';
import { getChatConfig } from './config.js';

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const MOBILE = /(?<!\d)01[016789][-.\s]?\d{3,4}[-.\s]?\d{4}(?!\d)/g;
const PHONE = /(?<!\d)0\d{1,2}[-.\s]\d{3,4}[-.\s]\d{4}(?!\d)/g;
/**
 * 하이픈·공백으로 이어진 숫자 묶음 — 숫자만 10자리 이상이면 계좌·카드번호로 보고 가린다.
 * 주소 경로·쿼리 값 안의 숫자(…/place/1430749953)는 제외한다
 */
const DIGIT_RUN = /(?<![/=\d])\d[\d\s-]{8,}\d/g;
/** 날짜 모양(2026-12-24, 12-24)은 자릿수에 세지 않는다 — "2026-12-24 18:00", "12-24 12-25" 는 질문에 필요한 날짜다 */
const DATE_GROUP = /\b\d{4}-\d{1,2}-\d{1,2}\b|\b\d{1,2}-\d{1,2}\b/g;
/** 스페이스홍 공식 연락처 — 개인정보가 아니므로 그대로 둔다 */
const OFFICIAL_PHONE_DIGITS = '01039092443';
const OFFICIAL_EMAIL = 'spacehongcs@gmail.com';

/**
 * 전화번호·이메일·긴 숫자열(계좌·카드 등)을 가린다. 금액·날짜는 그대로 둔다.
 * 로그 저장 전과, 질문을 OpenAI(임베딩·답변)로 보내기 전에 쓴다.
 */
export function maskPersonalInfo(text) {
  const isOfficialPhone = (match) => match.replace(/\D/g, '') === OFFICIAL_PHONE_DIGITS;
  return String(text || '')
    .replace(EMAIL, (match) => (match.toLowerCase() === OFFICIAL_EMAIL ? match : '[이메일]'))
    .replace(MOBILE, (match) => (isOfficialPhone(match) ? match : '[전화번호]'))
    .replace(PHONE, (match) => (isOfficialPhone(match) ? match : '[전화번호]'))
    .replace(DIGIT_RUN, (match) => {
      if (isOfficialPhone(match)) return match;
      const digits = match.replace(DATE_GROUP, ' ').replace(/\D/g, '');
      return digits.length >= 10 ? '[번호]' : match;
    });
}

let lastWarningAt = 0;
function warnThrottled(message, detail) {
  if (Date.now() - lastWarningAt < 10 * 60 * 1000) return;
  lastWarningAt = Date.now();
  logger.warn(detail, message);
}

/** 응답이 끝난 뒤 백그라운드로 저장한다 (await 하지 않아도 된다) */
export async function saveChatLog(row) {
  if (!getChatConfig().logEnabled) return;
  try {
    const { supabase } = await import('../supabase.js');
    const { error } = await supabase.from('chat_messages').insert({
      ...row,
      question: maskPersonalInfo(row.question),
      answer: row.answer ? maskPersonalInfo(row.answer) : row.answer,
    });
    if (error) warnThrottled('[chat] 대화 로그 저장 실패 (supabase/chatbot.sql 실행 여부 확인)', { err: error.message });
  } catch (err) {
    warnThrottled('[chat] 대화 로그 저장 중 예외', { err: err.message });
  }
}

/**
 * 답변 평가 저장 — 같은 세션에서 받은 답변만 평가할 수 있다
 * @returns {Promise<boolean>}
 */
export async function saveFeedback({ messageId, sessionId, rating }) {
  try {
    const { supabase } = await import('../supabase.js');
    const { data, error } = await supabase
      .from('chat_messages')
      .update({ feedback: rating, feedback_at: new Date().toISOString() })
      .eq('id', messageId)
      .eq('session_id', sessionId)
      .select('id');
    if (error) {
      warnThrottled('[chat] 피드백 저장 실패', { err: error.message });
      return false;
    }
    return Array.isArray(data) && data.length > 0;
  } catch (err) {
    warnThrottled('[chat] 피드백 저장 중 예외', { err: err.message });
    return false;
  }
}
