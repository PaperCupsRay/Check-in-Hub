import assert from 'node:assert/strict';
import { newapiAdapter as adapter } from '../src/adapters/newapi.js';
import { extractQuotaInfo } from '../src/quota.js';

const site = { type: 'newapi', baseUrl: 'https://api.12zx.net/', auth: { cookie: 'session=fixture' } };
const open = { success: true, data: { enabled: true, today_checked_in: false } };
const originalFetch = globalThis.fetch;
async function run(action, pre, post) {
  const methods = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'https://api.12zx.net/api/user/checkin');
    methods.push(init.method);
    const get = init.method === 'GET';
    assert.equal(new Headers(init.headers).get('Cookie'), get ? 'session=fixture' : 'session=next');
    assert.equal(init.body, undefined);
    const reply = get ? pre : post;
    if (reply instanceof Response) return reply;
    return Response.json(reply, { headers: { 'Set-Cookie': `session=${get ? 'next' : 'final'}; Path=/` } });
  };
  const result = await adapter[action](site);
  assert.deepEqual(methods, post === undefined ? ['GET'] : ['GET', 'POST']);
  return result;
}

try {
  assert.deepEqual((await run('status', open)).status, { enabled: true, checkedInToday: false });
  const done = await run('checkin', { success: true, data: { enabled: true, today_checked_in: true } });
  assert.equal(done.ok, true);
  assert.equal(done.result.alreadyCheckedIn, true);
  assert.equal(done.tokens.cookie, 'session=next');
  const disabled = { success: true, data: { enabled: false } };
  assert.equal((await run('status', disabled)).status.enabled, false);
  assert.equal((await run('checkin', disabled)).retryable, false);
  for (const pre of [{ success: false }, { success: true, data: { enabled: true } },
    { success: true, data: { enabled: true, today_checked_in: 'false' } },
    new Response('<html>login</html>'), Response.json(open, { status: 401 })]) {
    assert.equal((await run('checkin', pre)).ok, false);
  }
  console.log('PASS 12ZX status, already signed, disabled and unknown status never submit');

  for (const [amount, quota, display] of [['0.123456', 61728, '$0.123456'], [0, 0, '$0.00'], [2, 1000000, '$2.00']]) {
    const result = await run('checkin', open, { success: true, data: { amount_awarded: amount } });
    assert.equal(result.ok, true);
    assert.equal(result.status.checkedInToday, true);
    assert.equal(result.tokens.cookie, 'session=final');
    assert.ok(result.message.includes(display));
    const info = extractQuotaInfo('newapi', result);
    assert.equal(info.lastReward, quota);
    assert.equal(info.quotaPerUnit, 500000);
  }
  for (const post of [{ success: false, data: { amount_awarded: 1 } }, {}, new Response('not JSON'),
    Response.json({ success: true }, { status: 500 })]) {
    assert.equal((await run('checkin', open, post)).ok, false);
  }
  assert.equal((await run('checkin', open, { success: true, data: {} })).result.reward, null);
  console.log('PASS 12ZX empty POST, wallet reward units, zero amount and explicit business success');

  globalThis.fetch = async (url, init) => {
    if (init.method === 'GET') {
      assert.match(new URL(url).search, /^\?month=\d{4}-\d\d$/);
      return Response.json(open);
    }
    assert.equal(init.body, '{}');
    return Response.json({ success: true, data: { quota_awarded: 7, amount_awarded: 20 } });
  };
  const standard = await adapter.checkin({ ...site, baseUrl: 'https://api.12zx.net.example.test' });
  assert.equal(standard.result.reward, 7);
  console.log('PASS ordinary New API monthly status and quota units unchanged');
} finally {
  globalThis.fetch = originalFetch;
}
