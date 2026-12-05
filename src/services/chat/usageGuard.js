/**
 * 비용·장애 감시 — 전체 하루 답변 상한 + API 오류 연속 발생 알림 (Telegram)
 *
 * 서버 메모리 기준이라 재배포·재시작 때 초기화된다 (대략적인 상한). 정확한 사용량은
 * OpenAI 대시보드(Usage)의 사용량과 chat_messages 의 토큰 기록으로 확인한다.
 */
import { sendAdminAlert } from '../telegramService.js';
import { logger } from '../../middleware/logger.js';

function kstDateKey(now) {
  return new Date(now.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

const daily = { day: null, count: 0, alerted: false };

/**
 * 하루 상한 안이면 1을 쓰고 true. 넘으면 false (처음 넘을 때 한 번 알림)
 */
export function consumeDailyQuota(limit, now = new Date()) {
  const today = kstDateKey(now);
  if (daily.day !== today) {
    daily.day = today;
    daily.count = 0;
    daily.alerted = false;
  }
  if (daily.count >= limit) {
    if (!daily.alerted) {
      daily.alerted = true;
      logger.warn({ limit }, '[chat] 하루 답변 상한 도달');
      sendAdminAlert('챗봇 하루 답변 상한 도달', `오늘(${today}) 답변 ${limit}건에 도달해 남은 시간 동안 챗봇이 연락처 안내로 응답합니다. 상한은 CHAT_DAILY_LIMIT 로 조정합니다.`);
    }
    return false;
  }
  daily.count += 1;
  return true;
}

const errors = { times: [], lastAlertAt: 0 };
const ERROR_WINDOW_MS = 10 * 60 * 1000;
const ERROR_THRESHOLD = 3;
const ALERT_COOLDOWN_MS = 30 * 60 * 1000;

/** OpenAI API 오류 기록 — 10분 안에 3번 이상이면 30분에 한 번 알림 */
export function reportUpstreamError(err, now = Date.now()) {
  errors.times = errors.times.filter((t) => now - t < ERROR_WINDOW_MS);
  errors.times.push(now);
  if (errors.times.length >= ERROR_THRESHOLD && now - errors.lastAlertAt > ALERT_COOLDOWN_MS) {
    errors.lastAlertAt = now;
    sendAdminAlert('챗봇 API 오류 반복', `최근 10분 동안 OpenAI API 오류 ${errors.times.length}회. 마지막 오류: ${err?.status ?? ''} ${err?.message ?? err}`.trim());
  }
}

/** 테스트용 */
export function resetUsageGuard() {
  daily.day = null;
  daily.count = 0;
  daily.alerted = false;
  errors.times = [];
  errors.lastAlertAt = 0;
}
