/**
 * 챗봇 API
 *
 * POST /api/chat           질문 → 답변 스트리밍 (Server-Sent Events)
 * POST /api/chat/feedback  답변 평가 (👍 1 / 👎 -1)
 * GET  /api/chat/status    동작 상태 (운영 확인용, 비밀값 없음)
 *
 * SSE 이벤트 (data 는 JSON)
 *   meta   { messageId }                         — 맨 처음 한 번
 *   delta  { text }                              — 답변 조각
 *   done   { messageId, stopReason, sources[] }  — 정상 종료 (stopReason: end_turn | max_tokens | refusal …)
 *   error  { code: 'busy' | 'unavailable' }      — 실패 (화면은 언어별 안내 문구로 바꿔 보여 준다)
 *
 * 스트림을 열기 전에 거절하는 경우는 일반 JSON 으로 응답한다:
 *   400 invalid_request / 429 rate_limited·daily_limit / 503 chat_unavailable
 */
import { Router } from 'express';
import crypto from 'node:crypto';
import { logger } from '../middleware/logger.js';
import { chatMinuteLimiter, chatDayLimiter, chatFeedbackLimiter } from '../middleware/chatRateLimit.js';
import { getChatConfig, getEmbeddingConfig } from '../services/chat/config.js';
import { getKnowledgeBase } from '../services/chat/knowledgeBase.js';
import { retrieveChunks } from '../services/chat/retriever.js';
import { buildSystem, buildMessages, extractSources } from '../services/chat/prompt.js';
import { buildRequest, openAnswerStream, collectText, classifyError } from '../services/chat/claude.js';
import { parseChatRequest, parseFeedbackRequest } from '../services/chat/chatValidation.js';
import { saveChatLog, saveFeedback } from '../services/chat/chatLog.js';
import { consumeDailyQuota, reportUpstreamError } from '../services/chat/usageGuard.js';

const router = Router();

const UNAVAILABLE = {
  success: false,
  code: 'chat_unavailable',
  errors: ['지금은 챗봇 상담을 이용할 수 없어요. 전화(010-3909-2443)나 이메일(spacehongCS@gmail.com)로 문의해 주세요.'],
};

const HEARTBEAT_MS = 15_000;

function openEventStream(res) {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  return (event, data) => {
    if (!res.writableEnded && !res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
}

router.post('/', chatMinuteLimiter, chatDayLimiter, async (req, res) => {
  const startedAt = Date.now();
  const config = getChatConfig();
  if (!config.enabled || !config.hasApiKey) return res.status(503).json(UNAVAILABLE);

  const parsed = parseChatRequest(req.body);
  if (!parsed.ok) return res.status(400).json({ success: false, code: 'invalid_request', errors: [parsed.error] });
  const { message, history, sessionId, lang, page } = parsed.value;

  let kb;
  try {
    kb = getKnowledgeBase();
  } catch (err) {
    logger.error({ err: err.message }, '[chat] 지식 문서를 읽지 못했습니다');
    return res.status(503).json(UNAVAILABLE);
  }

  if (!consumeDailyQuota(config.dailyLimit)) {
    return res.status(429).json({
      success: false,
      code: 'daily_limit',
      errors: ['오늘 챗봇 상담이 많아 잠시 쉬고 있어요. 전화(010-3909-2443)나 이메일(spacehongCS@gmail.com)로 문의해 주세요.'],
    });
  }

  const messageId = crypto.randomUUID();
  const send = openEventStream(res);
  send('meta', { messageId });
  const heartbeat = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n');
  }, HEARTBEAT_MS);

  let stream = null;
  let clientGone = false;
  res.on('close', () => {
    clearInterval(heartbeat);
    if (!res.writableFinished) {
      clientGone = true;
      stream?.abort();
    }
  });

  const log = {
    id: messageId,
    session_id: sessionId,
    lang,
    page,
    question: message,
    model: config.model,
  };

  try {
    const { chunks, mode } = await retrieveChunks({ message, history, topK: config.topK });
    log.chunk_ids = chunks.map((c) => c.id);
    log.retrieval = mode;
    if (clientGone) return;

    const request = buildRequest({
      system: buildSystem(kb.pinnedText),
      messages: buildMessages({ message, history, chunks, lang }),
      config,
    });
    stream = openAnswerStream(request);
    stream.on('text', (text) => send('delta', { text }));
    stream.on('error', () => {}); // 오류는 finalMessage() 에서 처리
    const final = await stream.finalMessage();

    const sources = final.stop_reason === 'refusal' ? [] : extractSources(final.content);
    send('done', { messageId, stopReason: final.stop_reason, sources });

    Object.assign(log, {
      answer: collectText(final.content),
      model: final.model,
      stop_reason: final.stop_reason,
      input_tokens: final.usage?.input_tokens ?? null,
      output_tokens: final.usage?.output_tokens ?? null,
      cache_read_tokens: final.usage?.cache_read_input_tokens ?? null,
      cache_creation_tokens: final.usage?.cache_creation_input_tokens ?? null,
    });
  } catch (err) {
    if (clientGone) {
      log.error = 'client_closed';
    } else {
      const code = classifyError(err);
      log.error = `${code}: ${err?.status ?? ''} ${err?.message ?? err}`.slice(0, 500);
      logger.error({ err: err?.message, status: err?.status }, '[chat] 답변 생성 실패');
      reportUpstreamError(err);
      send('error', { code });
    }
  } finally {
    clearInterval(heartbeat);
    if (!res.writableEnded) res.end();
    log.latency_ms = Date.now() - startedAt;
    saveChatLog(log);
  }
});

router.post('/feedback', chatFeedbackLimiter, async (req, res) => {
  const parsed = parseFeedbackRequest(req.body);
  if (!parsed.ok) return res.status(400).json({ success: false, errors: [parsed.error] });
  const saved = await saveFeedback(parsed.value);
  res.json({ success: saved });
});

router.get('/status', (req, res) => {
  const config = getChatConfig();
  let kbInfo = null;
  try {
    const kb = getKnowledgeBase();
    kbInfo = { version: kb.version, documents: kb.docs.length, chunks: kb.chunks.length };
  } catch (err) {
    kbInfo = { error: err.message };
  }
  res.json({
    success: true,
    data: {
      enabled: config.enabled && config.hasApiKey,
      model: config.model,
      retrieval: getEmbeddingConfig() ? 'hybrid' : 'lexical',
      knowledge: kbInfo,
    },
  });
});

export default router;
