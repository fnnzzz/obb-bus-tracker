import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveWhen, viennaDateTime, viennaInstant } from '../when.mjs';

// 15:00 on 30 December in Vienna (UTC+1)
const now = new Date('2026-12-30T14:00:00Z');
const when = (date, time, mode) => resolveWhen({ date, time, mode }, now);

test('Vienna wall clock converts both ways, also in summer', () => {
  assert.deepEqual(viennaDateTime(now), { date: '2026-12-30', time: '15:00' });
  assert.equal(viennaInstant('2026-12-30', '19:00').toISOString(), '2026-12-30T18:00:00.000Z');
  assert.equal(viennaInstant('2027-07-01', '19:00').toISOString(), '2027-07-01T17:00:00.000Z');
});

test('no time, or today without a time, means leaving now', () => {
  assert.deepEqual(when(null, null, 'arrive'), { when: null });
  assert.deepEqual(when('2026-12-30', null, 'arrive'), { when: null });
});

test('a time without a date is the next occurrence', () => {
  assert.deepEqual(when(null, '19:00', 'arrive'), { when: { date: '2026-12-30', time: '19:00', mode: 'arrive' } });
  assert.deepEqual(when(null, '09:00', 'arrive'), { when: { date: '2026-12-31', time: '09:00', mode: 'arrive' } });
});

test('leaving "now" said as the current clock time does not jump to tomorrow', () => {
  assert.deepEqual(when(null, '15:00', 'depart'), { when: null });
  assert.deepEqual(when('2026-12-30', '14:56', 'depart'), { when: null });
  assert.equal(when(null, '14:00', 'depart').when.date, '2026-12-31');
});

test('a said date and time already past falls back to now and says so', () => {
  assert.deepEqual(when('2026-12-30', '09:00', 'arrive'), { when: null, passed: true });
  assert.deepEqual(when('2026-12-29', null, 'arrive'), { when: null, passed: true });
});

test('a future date without a time starts at noon', () => {
  assert.deepEqual(when('2027-01-02', null, 'arrive'), { when: { date: '2027-01-02', time: '12:00', mode: 'depart' } });
});

test('rubbish from the model or the client is ignored', () => {
  assert.deepEqual(when('tomorrow', '7 pm', 'arrive'), { when: null });
  assert.deepEqual(resolveWhen(null, now), { when: null });
  assert.equal(when(null, '19:00', 'whatever').when.mode, 'arrive');
});

// "на сьому": neither morning nor evening was said, so the next seven o'clock is meant
const nextOf = (time, clock, date = null) => resolveWhen({ time, date, mode: 'arrive', dayHalf: 'unsaid' }, new Date(`2026-12-30T${clock}:00+01:00`)).when;

test('a time without morning or evening is the one that comes next', () => {
  assert.deepEqual(nextOf('07:00', '14:10'), { date: '2026-12-30', time: '19:00', mode: 'arrive' });
  assert.deepEqual(nextOf('19:30', '06:10'), { date: '2026-12-30', time: '07:30', mode: 'arrive' });
  assert.deepEqual(nextOf('19:00', '21:10'), { date: '2026-12-31', time: '07:00', mode: 'arrive' });
  assert.deepEqual(nextOf('07:00', '14:10', '2026-12-30'), { date: '2026-12-30', time: '19:00', mode: 'arrive' });
  assert.deepEqual(nextOf('12:00', '09:00'), { date: '2026-12-30', time: '12:00', mode: 'arrive' });
});

test('but never the middle of the night', () => {
  assert.deepEqual(nextOf('02:00', '14:10'), { date: '2026-12-31', time: '14:00', mode: 'arrive' });
  assert.deepEqual(nextOf('12:00', '21:00'), { date: '2026-12-31', time: '12:00', mode: 'arrive' });
});

test('for another day the likelier reading stays', () => {
  assert.deepEqual(nextOf('08:00', '14:10', '2026-12-31'), { date: '2026-12-31', time: '08:00', mode: 'arrive' });
});
