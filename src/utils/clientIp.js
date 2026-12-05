/**
 * 방문자 IP — 요청 제한(rate limit) 키로 쓴다
 *
 * Render 앞단(Cloudflare)은 방문자 IP 를 CF-Connecting-IP 에 넣는다. Render 는 X-Forwarded-For 를
 * 덮어쓰지 않고 덧붙인다는 보고가 있어, 'trust proxy' 1 로 얻는 req.ip 는 방문자가 아니라 프록시 주소일 수 있다
 * (그러면 모든 방문자가 같은 제한을 나눠 쓴다). 그래서 Cloudflare 헤더를 먼저 보고, 없으면 req.ip 를 쓴다.
 * 배포 후 GET /api/chat/status 의 request.ip 가 내 IP 와 같은지 확인한다.
 */
import { isIP } from 'node:net';

const HEADERS = ['cf-connecting-ip', 'true-client-ip'];

/** @returns {{ ip: string, source: string }} */
export function resolveClientIp(req) {
  for (const name of HEADERS) {
    const value = req.headers?.[name];
    if (typeof value === 'string' && isIP(value.trim())) return { ip: value.trim(), source: name };
  }
  return { ip: req.ip || req.socket?.remoteAddress || 'unknown', source: 'req.ip' };
}

export function getClientIp(req) {
  return resolveClientIp(req).ip;
}
