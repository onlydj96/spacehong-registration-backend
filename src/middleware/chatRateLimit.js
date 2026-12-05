/**
 * 챗봇 요청 제한 (방문자 IP 기준)
 *
 * ipKeyGenerator 는 IP 문자열을 받는다 (IPv6 는 /56 으로 묶는다).
 * (요청 객체를 그대로 넘기면 요청마다 키가 달라져 제한이 걸리지 않는다)
 * 방문자 IP 는 utils/clientIp.js — Render·Cloudflare 앞단에서 프록시 주소로 묶이지 않도록 한다.
 * 한도는 요청이 들어올 때 환경변수에서 읽는다 (CHAT_RATE_PER_MINUTE, CHAT_RATE_PER_DAY).
 */
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { getChatConfig } from '../services/chat/config.js';
import { getClientIp } from '../utils/clientIp.js';

const keyGenerator = (req) => ipKeyGenerator(getClientIp(req));

const limitResponse = (code, message) => (req, res) =>
  res.status(429).json({ success: false, code, errors: [message] });

export const chatMinuteLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: () => getChatConfig().ratePerMinute,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator,
  handler: limitResponse('rate_limited', '질문이 너무 빠르게 이어지고 있어요. 잠시 후 다시 시도해 주세요.'),
});

export const chatDayLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  limit: () => getChatConfig().ratePerDay,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator,
  handler: limitResponse('rate_limited_day', '오늘 질문 가능 횟수를 모두 사용했어요. 전화나 이메일로 문의해 주세요.'),
});

export const chatFeedbackLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator,
  handler: limitResponse('rate_limited', '요청이 너무 많습니다.'),
});
