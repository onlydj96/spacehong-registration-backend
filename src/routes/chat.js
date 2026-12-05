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
 *   done   { messageId, stopReason, sources[] }  — 정상 종료 (stopReason: end_turn | max_tokens | refusal)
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
import { retrieveChunks, getLastRetrieval } from '../services/chat/retriever.js';
import { buildMessages, attributeSources } from '../services/chat/prompt.js';
import { buildRequest, openAnswerStream, toStopReason, classifyError } from '../services/chat/llm.js';
import { parseChatRequest, parseFeedbackRequest } from '../services/chat/chatValidation.js';
import { saveChatLog, saveFeedback, maskPersonalInfo } from '../services/chat/chatLog.js';
import { consumeDailyQuota, reportUpstreamError } from '../services/chat/usageGuard.js';
import { resolveClientIp } from '../utils/clientIp.js';

const router = Router();

const UNAVAILABLE = {
  success: false,
  code: 'chat_unavailable',
  errors: ['지금은 챗봇 상담을 이용할 수 없어요. 전화(010-3909-2443)나 이메일(spacehongCS@gmail.com)로 문의해 주세요.'],
};

const HEARTBEAT_MS = 15_000;
/** 끝 표시(finish_reason) 뒤 사용량·[DONE] 을 기다리는 최대 시간 */
const FINISHED_TAIL_MS = 5_000;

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

/** 사용자에게 "잠시 후 다시" 안내할 실패 (OpenAI 오류가 아닌 경우) */
const busyError = (message) => Object.assign(new Error(message), { busy: true });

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

  // OpenAI(임베딩·답변)로 보내는 글에서는 전화번호·이메일·계좌번호를 가린다 (공식 연락처는 그대로)
  const modelMessage = maskPersonalInfo(message);
  const modelHistory = history.map((m) => ({ role: m.role, content: maskPersonalInfo(m.content) }));

  const messageId = crypto.randomUUID();
  const send = openEventStream(res);
  send('meta', { messageId });
  const heartbeat = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n');
  }, HEARTBEAT_MS);

  let stream = null;
  let clientGone = false;
  let idleTimer = null;
  let stalled = false;
  let finishReason = null;
  // 사용자가 창을 닫으면 OpenAI 요청도 멈춘다 — 응답 헤더를 기다리는 중(재시도 대기 포함)이든 답변 도중이든
  const upstream = new AbortController();
  // 헤더 뒤에 멈춘 스트림 감시. 끝 표시(finish_reason)를 받은 뒤에는 사용량·[DONE] 만 남았으므로 짧게 기다린다.
  // controller.abort() 는 반복문을 조용히 끝내므로 표시(stalled)로 구분한다
  const armIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(
      () => {
        stalled = true;
        stream?.controller?.abort();
      },
      finishReason ? Math.min(config.streamIdleMs, FINISHED_TAIL_MS) : config.streamIdleMs,
    );
  };
  res.on('close', () => {
    clearInterval(heartbeat);
    if (!res.writableFinished) {
      clientGone = true;
      upstream.abort(); // 반복문은 조용히 끝나고, 헤더 전이면 APIUserAbortError 로 끝난다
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
    const { chunks, mode, vectorScores } = await retrieveChunks({ message: modelMessage, history: modelHistory, topK: config.topK });
    log.chunk_ids = chunks.map((c) => c.id);
    log.retrieval = mode;
    if (clientGone) {
      log.error = 'client_closed';
      return;
    }

    const request = buildRequest({
      messages: buildMessages({ message: modelMessage, history: modelHistory, chunks, lang, pinnedText: kb.pinnedText }),
      config,
      sessionId,
    });
    stream = await openAnswerStream(request, { signal: upstream.signal });
    if (clientGone) {
      stream.controller.abort();
      log.error = 'client_closed';
      return;
    }
    armIdleTimer();

    let answer = '';
    let refusal = '';
    let usage = null;
    let model = config.model;
    try {
      for await (const chunk of stream) {
        if (chunk.model) model = chunk.model;
        if (chunk.usage) usage = chunk.usage;
        const choice = chunk.choices?.[0];
        if (choice?.delta?.refusal) refusal += choice.delta.refusal;
        const text = choice?.delta?.content;
        if (text) {
          answer += text;
          send('delta', { text });
        }
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        armIdleTimer();
      }
    } catch (err) {
      // 끝 표시까지 받은 뒤(사용량·[DONE] 전) 끊긴 것은 완성된 답변이다 — 사용량만 비운 채 마무리한다
      if (!finishReason || clientGone) throw err;
      logger.warn({ err: err?.message }, '[chat] 답변 끝 표시 뒤 스트림이 끊김 (답변은 완료)');
    }
    clearTimeout(idleTimer);

    Object.assign(log, {
      answer: answer.trim() || refusal.trim() || null,
      model,
      input_tokens: usage?.prompt_tokens ?? null,
      output_tokens: usage?.completion_tokens ?? null,
      cache_read_tokens: usage?.prompt_tokens_details?.cached_tokens ?? null,
      cache_creation_tokens: usage?.prompt_tokens_details?.cache_write_tokens ?? null,
    });
    if (clientGone) {
      log.error = 'client_closed';
      return;
    }
    if (stalled && !finishReason) throw busyError(`답변 스트림이 ${config.streamIdleMs}ms 동안 멈춤`);
    const refused = Boolean(refusal);
    // 끝 표시(finish_reason) 없이 끝난 스트림은 중간에 끊긴 것 — 잘린 글을 완성된 답변으로 보여 주지 않는다
    if (!finishReason && !refused) throw busyError('답변 스트림이 끝 표시 없이 끊김');

    const stopReason = toStopReason(finishReason, refused);
    log.stop_reason = stopReason;
    if (!answer.trim() && stopReason !== 'refusal') {
      // 추론에 출력 상한을 다 쓰는 등 보여 줄 글이 없을 때
      throw busyError(`빈 답변 (finish_reason: ${finishReason})`);
    }
    // 영어 답변은 질문과의 벡터 유사도로 참고 링크를 고른다. 이전 대화가 있으면 검색 질의가 직전 질문과 합쳐진
    // 것이라 앞 주제 페이지가 붙을 수 있어 쓰지 않는다 (그때는 글자 겹침으로만 고른다)
    const sources =
      stopReason === 'refusal'
        ? []
        : attributeSources(answer, chunks, { index: kb.lexicalIndex, vectorScores: modelHistory.length ? undefined : vectorScores });
    send('done', { messageId, stopReason, sources });
  } catch (err) {
    if (clientGone) {
      log.error = 'client_closed';
    } else {
      const code = err?.busy ? 'busy' : classifyError(err);
      log.error = `${code}: ${err?.status ?? ''} ${err?.message ?? err}`.slice(0, 500);
      logger.error({ err: err?.message, status: err?.status, code: err?.code }, '[chat] 답변 생성 실패');
      reportUpstreamError(err); // 10분에 3번 이상이면 Telegram 알림 (멈춤·끊김 반복도 장애 신호)
      send('error', { code });
    }
  } finally {
    clearTimeout(idleTimer);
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
      reasoningEffort: config.reasoningEffort,
      retrieval: getEmbeddingConfig() ? 'hybrid' : 'lexical',
      embeddingModel: getEmbeddingConfig()?.model ?? null,
      // 설정이 hybrid 여도 벡터가 적재되지 않았으면(kb:ingest 전) 실제 검색은 lexical — 마지막 질문 기준
      lastRetrieval: getLastRetrieval(),
      knowledge: kbInfo,
      // 요청 제한이 방문자별로 걸리는지 확인용: 부른 사람 자신의 IP 와 그 출처 (배포 후 내 IP 와 같아야 한다)
      request: resolveClientIp(req),
    },
  });
});

export default router;
