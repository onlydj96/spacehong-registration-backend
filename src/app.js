import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { getClientIp } from './utils/clientIp.js';
import healthRouter from './routes/health.js';
import reservationsRouter from './routes/reservations.js';
import siteVisitsRouter from './routes/siteVisits.js';
import settlementsRouter from './routes/settlements.js';
import analyticsRouter from './routes/analytics.js';
import adminRouter from './routes/admin/index.js';
import testimonialsRouter from './routes/testimonials.js';
import chatRouter from './routes/chat.js';
import { errorHandler } from './middleware/errorHandler.js';
import { requestLogger } from './middleware/logger.js';
import { ALLOWED_ORIGINS } from './utils/constants.js';

const app = express();

// Trust proxy (needed for rate limiting behind reverse proxy like Vercel)
app.set('trust proxy', 1);

app.use(helmet());
// 챗봇 답변(SSE)은 압축하지 않는다 — compression 이 응답을 모아 두면 글자가 한꺼번에 몰려 나온다
app.use(compression({
  filter: (req, res) => (req.path.startsWith('/api/chat') ? false : compression.filter(req, res)),
}));
app.use(requestLogger);

app.use(cors({
  origin: ALLOWED_ORIGINS,
  methods: ['GET', 'POST', 'PATCH', 'DELETE', 'PUT'],
  credentials: true,
}));

app.use(express.json({ limit: '5mb' }));

/**
 * Rate limit key generator
 * IP 기반으로만 제한하여 User-Agent 조작을 통한 우회 방지
 * Uses ipKeyGenerator helper for proper IPv6 handling
 *
 * 보안 고려사항:
 * - User-Agent는 클라이언트가 쉽게 조작 가능하므로 키에서 제외
 * - 방문자 IP 는 utils/clientIp.js (Cloudflare 헤더 우선, 없으면 trust proxy 를 거친 req.ip)
 * - 동일 NAT 뒤의 사용자들은 동일한 제한을 받음 (보안과 편의 트레이드오프)
 *
 * ipKeyGenerator 는 IP 문자열을 받는다. 예전처럼 (req, res) 를 넘기면 요청 객체가 그대로 키가 되어
 * 요청마다 키가 달라지고(제한이 걸리지 않음), 제한기 메모리에 요청 객체(본문 포함)가 창 시간 동안 남았다.
 */
const generateRateLimitKey = (req) => ipKeyGenerator(getClientIp(req));

// Rate limiter for public form submissions (strict)
const submissionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10, // 10 requests per window
  message: { success: false, errors: ['너무 많은 요청입니다. 잠시 후 다시 시도해주세요.'] },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: generateRateLimitKey,
  // Skip rate limiting in development
  skip: () => process.env.NODE_ENV === 'development',
});

// Rate limiter for admin API (more permissive but still protected)
const adminLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 100, // 100 requests per minute
  message: { success: false, errors: ['요청이 너무 많습니다. 잠시 후 다시 시도해주세요.'] },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: generateRateLimitKey,
});

// Rate limiter for analytics tracking (public, lightweight — fire-and-forget)
const analyticsLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 60, // 60 page views per minute per IP
  message: { success: true }, // Never block UX — return success even on limit
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: generateRateLimitKey,
  skipFailedRequests: true,
});

// Rate limiter for search endpoint (prevent abuse)
const searchLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 30, // 30 searches per minute
  message: { success: false, errors: ['검색 요청이 너무 많습니다. 잠시 후 다시 시도해주세요.'] },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: generateRateLimitKey,
});

app.use('/api/health', healthRouter);
app.use('/api/testimonials', testimonialsRouter);
app.use('/api/analytics', analyticsLimiter, analyticsRouter);
app.use('/api/reservations', submissionLimiter, reservationsRouter);
app.use('/api/site-visits', submissionLimiter, siteVisitsRouter);
app.use('/api/settlements', submissionLimiter, settlementsRouter);
// 챗봇 — 요청 제한은 라우터 안에서 엔드포인트별로 건다 (middleware/chatRateLimit.js)
app.use('/api/chat', chatRouter);
app.use('/api/admin/search', searchLimiter); // Apply search limiter before admin router
app.use('/api/admin', adminLimiter, adminRouter);

app.use((req, res) => {
  res.status(404).json({
    success: false,
    errors: ['요청하신 경로를 찾을 수 없습니다.'],
  });
});

app.use(errorHandler);

export default app;
