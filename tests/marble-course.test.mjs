import assert from 'node:assert/strict';
import test from 'node:test';
import { course, simulateCourse } from '../marble/course.mjs';

test('a seeded full field produces a bounded, repeatable race with unique finish positions', () => {
  const race = simulateCourse(100, 42);
  assert.deepEqual(race, simulateCourse(100, 42));
  assert.equal(race.order.length, 100);
  assert.equal(new Set(race.order).size, 100);
  assert.ok(race.frames.length <= 601);
  for (const marble of race.order) {
    assert.equal(race.frames.at(-1)[marble * 2 + 1], course.height);
  }
});
