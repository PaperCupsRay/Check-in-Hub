import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listAdapters, runAction } from '../src/adapters/index.js';
import { withChannelTransport } from '../src/channel-transport.js';
import { extractQuotaInfo } from '../src/quota.js';

const origin = 'https://www.12zx.net';
const site = { type: '12zx', baseUrl: origin, auth: { cookie: 'forum=fixture' }, options: { retryCount: 0 } };
const unsigned = { checkin: { checked_in_today: false, reward_points: 93, reward_experience: 1 } };
const checkin = { date: '2026-12-15', checked_in_today: true, reward_points: 93, reward_experience: 1,
  consecutive_days: 1, last_checkin_date: '2026-12-15', total_checkin_days: 1 };
const signed = { checkin, points: { available: 124 }, daily_earned: 94, tasks: ['unrelated-task'] };
const claim = { success: true, checkin, awarded_points: 93, awarded_experience: 1, available_points: 124 };
function fixture(replies, channel = site) {
  const calls = [];
  const active = withChannelTransport(channel, async (url, init) => {
    calls.push({ url, ...init, headers: new Headers(init.headers) });
    const reply = replies.shift();
    assert.ok(reply, 'unexpected request');
    return reply instanceof Response ? reply : Response.json(reply);
  });
  return { calls, run: (action = 'checkin') => runAction(active.type, action, active) };
}

test('12ZX forum reads points and experience without dollar conversion or repeating the claim', async () => {
  const adapter = listAdapters().find(a => a.id === '12zx');
  assert.equal(adapter.capabilities.quotaPerUnit, null);
  assert.equal(adapter.capabilities.browser, false);
  const { calls, run } = fixture([signed]);
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.result.alreadyCheckedIn, true);
  assert.equal(result.result.rewardPoints, 93);
  assert.equal(result.result.rewardExperience, 1);
  assert.equal(result.status.availablePoints, 124);
  assert.equal(result.status.currentStreak, 1);
  assert.equal(result.status.totalCheckInDays, 1);
  assert.equal(result.result.reward, undefined);
  assert.equal(extractQuotaInfo('12zx', result), null);
  assert.match(result.message, /93 算力.*1 经验.*连续 1 天.*124 算力/);
  assert.doesNotMatch(JSON.stringify(result), /\$|unrelated-task|forum=fixture/);
  assert.deepEqual(calls.map(c => c.method), ['GET']);
});

test('12ZX follows growth center GET and bodyless POST with same-origin cookie rotation', async () => {
  const { calls, run } = fixture([
    Response.json(unsigned, { headers: { 'Set-Cookie': 'forum=rotated; HttpOnly; Path=/' } }),
    Response.json(claim, { headers: { 'Set-Cookie': 'forum=final; HttpOnly; Path=/' } }),
  ], { ...site, baseUrl: origin + '/account/growth/', auth: { ...site.auth, token: 'unrelated', userId: '123' } });
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.result.alreadyCheckedIn, false);
  assert.equal(result.tokens.cookie, 'forum=final');
  assert.deepEqual(calls.map(c => [c.method, c.url, c.headers.get('Cookie')]), [
    ['GET', origin + '/api/users/me/points-tasks', 'forum=fixture'],
    ['POST', origin + '/api/users/me/checkin', 'forum=rotated'],
  ]);
  for (const c of calls) {
    assert.equal(c.redirect, 'manual');
    assert.equal(c.body, undefined);
    assert.equal(c.headers.get('Referer'), origin + '/account/growth');
    assert.equal(c.headers.has('Authorization'), false);
    assert.equal(c.headers.has('New-Api-User'), false);
  }
  assert.equal(calls[1].headers.get('Origin'), origin);
  assert.equal(calls[1].headers.has('Content-Type'), false);
});

test('12ZX status, account and login checks never claim or count unearned points', async () => {
  for (const action of ['status', 'me', 'login']) {
    const { calls, run } = fixture([unsigned]);
    const result = await run(action);
    assert.equal(result.status.checkedInToday, false);
    assert.equal(result.status.rewardPoints, null);
    assert.deepEqual(calls.map(c => c.method), ['GET']);
  }
  const zero = await fixture([unsigned, { ...claim, awarded_points: 0, awarded_experience: 0 }]).run();
  assert.match(zero.message, /奖励 0 算力.*0 经验/);
});

test('12ZX never submits when logged out or the status is unknown', async () => {
  for (const pre of [new Response(null, { status: 401 }), new Response(null, { status: 307 }),
    new Response('<html>login</html>'), {}, { checkin: { checked_in_today: 'false' } },
    { success: false, message: '今日已签到', ...unsigned }]) {
    const { calls, run } = fixture([pre]);
    const r = await run();
    assert.equal(r.ok, false);
    assert.deepEqual(calls.map(c => c.method), ['GET']);
  }
});

test('12ZX requires confirmation of an ambiguous POST and never repeats a confirmed claim', async () => {
  for (const state of [signed, unsigned]) {
    const { calls, run } = fixture([unsigned, new Response(null, { status: 204 }), state]);
    const result = await run();
    assert.equal(result.ok, state === signed);
    assert.deepEqual(calls.map(c => c.method), ['GET', 'POST', 'GET']);
  }
  for (const post of [{ success: false, message: '已签到', checkin }, { success: true, ...unsigned }, { checkin }]) {
    const { run, calls } = fixture([unsigned, post, unsigned]);
    assert.equal((await run()).ok, false);
    assert.equal(calls.filter(c => c.method === 'POST').length, 1);
  }
});

test('12ZX credentials stay scoped to the forum, legacy API channels stop instead of posting', async () => {
  for (const channel of [{ ...site, auth: {} }, { ...site, baseUrl: 'https://www.12zx.net.example.org' },
    { ...site, baseUrl: 'https://api.12zx.net' }, { ...site, type: 'newapi', baseUrl: 'https://api.12zx.net' }]) {
    const { calls, run } = fixture([], channel);
    for (const action of ['status', 'checkin']) assert.equal((await run(action)).ok, false);
    assert.equal(calls.length, 0);
  }
  const standard = fixture([{ success: true, data: { checked_in_today: false } },
    { success: true, data: { quota_awarded: 7 } }], { ...site, type: 'newapi', baseUrl: 'https://api.12zx.net.example.org' });
  assert.equal((await standard.run()).result.reward, 7);
  assert.match(standard.calls[0].url, /\/api\/user\/checkin\?month=/);
});
