/**
 * 자정을 넘는 대관 종료 시간 ("익일 HH:MM")
 * DB end_time 은 PostgreSQL time 타입이라 "익일 00:00" 을 그대로 넣으면 22007 오류로 예약이 저장되지 않았다.
 * 저장할 때는 HH:MM 만 넣고, 표시할 때 종료 ≤ 시작이면 다음날 종료로 되살린다.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toDbEndTime, parseMinutes } from '../src/utils/helpers.js';
import { formatTimeRange } from '../src/utils/documentHelpers.js';

test('toDbEndTime: "익일 " 을 떼고 time 타입에 들어가는 HH:MM 만 남긴다', () => {
  assert.equal(toDbEndTime('익일 00:00'), '00:00');
  assert.equal(toDbEndTime('익일 02:30'), '02:30');
  assert.equal(toDbEndTime('22:00'), '22:00');
});

test('formatTimeRange: DB 값("HH:MM:SS")에서 다음날 종료를 되살린다', () => {
  assert.equal(formatTimeRange('18:00:00', '22:00:00'), '18:00 ~ 22:00');
  assert.equal(formatTimeRange('19:00:00', '00:00:00'), '19:00 ~ 익일 00:00');
  assert.equal(formatTimeRange('20:00:00', '02:30:00'), '20:00 ~ 익일 02:30');
  assert.equal(formatTimeRange('10:00:00', '10:00:00'), '10:00 ~ 익일 10:00'); // 24시간 대관
  assert.equal(formatTimeRange('', '10:00:00'), '-');
});

test('저장 → 표시 왕복: 모든 시작·종료 조합에서 원래 종료 시간으로 돌아온다 (4~24시간)', () => {
  const slots = [];
  for (let m = 0; m < 24 * 60; m += 30) {
    slots.push(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
  }
  const endCandidates = [...slots, ...slots.map((t) => `익일 ${t}`)];
  let checked = 0;
  for (const start of slots) {
    for (const end of endCandidates) {
      const hours = (parseMinutes(end) - parseMinutes(start)) / 60;
      if (hours < 4 || hours > 24) continue; // 검증 미들웨어가 거르는 범위
      const fromDb = `${toDbEndTime(end)}:00`; // PostgREST 는 time 을 HH:MM:SS 로 돌려준다
      assert.equal(formatTimeRange(`${start}:00`, fromDb), `${start} ~ ${end}`);
      checked++;
    }
  }
  assert.ok(checked > 1000);
});
