import assert from 'node:assert/strict';
import { test, beforeEach } from 'node:test';
import { createHash } from 'node:crypto';
import { listAdapters, runAction } from '../src/adapters/index.js';
import { forum12zxAdapter } from '../src/adapters/12zx.js';
import { withChannelTransport } from '../src/channel-transport.js';

// Every response is local; an accidentally unwrapped request must never reach the forum.
beforeEach(t => t.mock.method(globalThis, 'fetch', () => assert.fail('real network is forbidden')));
const origin = 'https://www.12zx.net';
const at = Date.parse('2026-12-15T04:00:00Z');
const accountId = 'fixture-user';
const site = (autoExchange = true) => ({ type: '12zx', baseUrl: origin,
  auth: { cookie: 'forum=original' }, options: { autoExchange, retryCount: 0 } });
const unsigned = { checkin: { checked_in_today: false } };
const checkin = { checked_in_today: true, date: '2026-12-15', reward_points: 93,
  reward_experience: 1, consecutive_days: 2, total_checkin_days: 4 };
const signed = { checkin, points: { available: 124 } };
const claimed = { success: true, checkin, awarded_points: 93, awarded_experience: 1, available_points: 124 };
const offer = { id: 'public-ai', rate: 10, maxPoints: 100, enabled: true,
  online: true, linked: true, pending: false, minLevel: 1 };
const quote = ({ account = {}, offer: patch = {}, orders = [] } = {}) => ({
  account: { userId: accountId, available: 100, level: 1, ...account }, offers: [{ ...offer, ...patch }], orders,
});
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const order = { id: 'public-ai', requestId: uuid(1), expectedUserId: accountId, points: 20, units: 200 };
const asReceipt = (value, status = 'applied') => ({ id: value.id, requestId: value.requestId,
  points: value.points, units: value.units, status });
const applied = call => Response.json({ ...JSON.parse(call.body), status: 'applied' });
const exchangePosts = calls => calls.filter(c => c.method === 'POST' && new URL(c.url).pathname === '/api/user/exchange');
const postedOrder = calls => JSON.parse(exchangePosts(calls)[0].body);

// An independent Node SHA-256 implementation also pins the namespace/encoding for future releases.
function expectedId(user = accountId, day = '2026-12-15') {
  const bytes = createHash('sha256').update(JSON.stringify(['checkin-hub:12zx:auto-exchange:v1', user, day])).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 0x50;
  bytes[8] = (bytes[8] & 63) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function fixture(t, replies, channel = site()) {
  const queue = [...replies], calls = [], unexpected = [];
  const active = withChannelTransport(channel, async (url, init) => {
    const call = { url, ...init, headers: new Headers(init.headers) };
    calls.push(call);
    if (!queue.length) { unexpected.push(`${init.method} ${url}`); throw Error('unexpected request'); }
    const reply = queue.shift();
    return typeof reply === 'function' ? reply(call) : reply instanceof Response ? reply : Response.json(reply);
  });
  t.after(() => { assert.deepEqual(unexpected, []); assert.equal(queue.length, 0, 'all fixture responses must be consumed'); });
  return { calls, active, run: (action = 'checkin', extra = {}, retryOptions = {}) => runAction('12zx', action, active, extra,
    { sleep: async () => assert.fail('unexpected check-in retry'), ...retryOptions }) };
}

test('auto exchange is opt-in only, with an explicit irreversible unattended-spending field', async t => {
  const field = listAdapters().find(a => a.id === '12zx').fields.find(f => f.key === 'options.autoExchange');
  assert.equal(field.type, 'checkbox');
  assert.notEqual(field.default, true);
  assert.match(field.label, /每日.*签到成功.*实时上限.*全部.*默认关闭.*无人值守.*不可撤销/);
  for (const value of [undefined, false, 'false', 'TRUE', ' true ', 1, '1', 'yes', 'on', {}, []]) {
    const channel = site(value);
    if (value === undefined) delete channel.options.autoExchange;
    const f = fixture(t, [signed], channel);
    const result = await f.run();
    assert.equal(result.ok, true);
    assert.equal(result.result.autoExchange, undefined);
    assert.equal(f.calls.length, 1);
  }
});

test('enabled auto never runs for read-only actions, failed, pending or degraded check-ins', async t => {
  for (const action of ['login', 'status', 'me', 'exchangeInfo']) {
    const f = fixture(t, [action === 'exchangeInfo' ? quote() : unsigned]);
    await f.run(action);
    assert.equal(f.calls.length, 1);
    assert.equal(exchangePosts(f.calls).length, 0);
  }
  const failed = fixture(t, [new Response(null, { status: 401 })]);
  const result = await failed.run();
  assert.equal(result.ok, false);
  assert.equal(result.result?.autoExchange, undefined);
  assert.equal(failed.calls.length, 1);
  for (const flags of [{ pending: true }, { degraded: true }]) {
    const mock = t.mock.method(forum12zxAdapter, 'checkin', async () => ({ ok: true, ...flags, message: 'deferred' }));
    try {
      const f = fixture(t, []);
      assert.equal((await f.run()).result?.autoExchange, undefined);
      assert.equal(f.calls.length, 0);
    } finally { mock.mock.restore(); }
  }
  const internal = fixture(t, []);
  await assert.rejects(internal.run('afterCheckin', { ok: true }), /不支持动作/);
});

test('successful daily check-in exchanges ALL the fresh live balance, stock and unit-cap minimum', async t => {
  t.mock.method(Date, 'now', () => at);
  const cases = [
    { account: { available: 125 }, offer: { maxPoints: 500 }, points: 125 },
    { account: { available: 9000 }, offer: { maxPoints: 31 }, points: 31 },
    { account: { available: 1000000 }, offer: { maxPoints: 1000000, rate: 3 }, points: 333333 },
    { account: { available: 2000000 }, offer: { maxPoints: 2000000, rate: 1 }, points: 1000000 },
  ];
  for (const c of cases) {
    const f = fixture(t, [unsigned, claimed, quote(c), applied], site('true'));
    const result = await f.run();
    const sent = postedOrder(f.calls);
    assert.deepEqual(sent, { id: 'public-ai', expectedUserId: accountId, requestId: expectedId(),
      points: c.points, units: c.points * (c.offer.rate || 10) });
    assert.equal(result.ok, true);
    assert.equal(result.result.success, true);
    assert.equal(result.result.alreadyCheckedIn, false);
    assert.equal(result.result.rewardPoints, 93);
    assert.equal(result.status.availablePoints, 124, 'the original check-in fields stay unchanged');
    assert.equal(result.result.autoExchange.status, 'applied');
    assert.equal(result.result.autoExchange.ok, true);
    assert.match(result.message, /签到成功.*自动兑换.*已到账/);
    assert.equal(result.attempts, 1);
    assert.deepEqual(f.calls.map(c => c.method), ['GET', 'POST', 'GET', 'POST']);
    assert.equal(f.calls[2].url, origin + '/api/user/exchange?page=1');
    assert.equal(f.calls[3].url, origin + '/api/user/exchange');
    assert.equal(f.calls[3].redirect, 'manual');
    assert.equal(f.calls[3].headers.get('Origin'), origin);
    assert.equal(f.calls[3].headers.get('Content-Type'), 'application/json');
  }
});

test('auto uses the successful check-in Cookie, then preserves quote and exchange rotations', async t => {
  t.mock.method(Date, 'now', () => at);
  const f = fixture(t, [
    Response.json(unsigned, { headers: { 'Set-Cookie': 'forum=pre; HttpOnly; Path=/' } }),
    Response.json(claimed, { headers: { 'Set-Cookie': 'forum=checked; HttpOnly; Path=/' } }),
    Response.json(quote(), { headers: { 'Set-Cookie': 'forum=quoted; HttpOnly; Path=/' } }),
    call => Response.json({ ...JSON.parse(call.body), status: 'applied' }, { headers: { 'Set-Cookie': 'forum=exchanged; HttpOnly; Path=/' } }),
  ]);
  const result = await f.run();
  assert.deepEqual(f.calls.map(c => c.headers.get('Cookie')), ['forum=original', 'forum=pre', 'forum=checked', 'forum=quoted']);
  assert.equal(result.tokens.cookie, 'forum=exchanged');
  assert.equal(result.result.rewardExperience, 1);
  assert.equal(result.result.currentStreak, 2);
  assert.doesNotMatch(JSON.stringify(result.result), /forum=/);
});

test('the shared hook also runs once after a lost check-in POST is recovered by status', async t => {
  t.mock.method(Date, 'now', () => at);
  const f = fixture(t, [unsigned, new Response(null, { status: 204 }),
    Response.json(signed, { headers: { 'Set-Cookie': 'forum=recovered; Path=/' } }), quote(), applied],
  { ...site(), options: { autoExchange: true, retryCount: 5 } });
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.equal(result.result.alreadyCheckedIn, true);
  assert.equal(result.result.autoExchange.status, 'applied');
  assert.match(result.message, /状态复查确认.*自动兑换/);
  assert.equal(result.tokens.cookie, 'forum=recovered');
  assert.equal(result.attempts, 1);
  assert.equal(result.maxAttempts, 6);
  assert.equal(f.calls.filter(c => c.url.endsWith('/api/users/me/checkin')).length, 1);
  assert.equal(exchangePosts(f.calls).length, 1);
  assert.equal(f.calls[3].headers.get('Cookie'), 'forum=recovered');
});

test('quote exports at most 20 validated public-ai receipts and only whitelisted receipt fields', async t => {
  const recent = Array.from({ length: 25 }, (_, n) => ({ ...asReceipt({ ...order, requestId: uuid(n + 10) }, n === 0 ? 'pending' : 'applied'),
    expectedUserId: 'private-user', private: 'private-payload', cookie: 'private-cookie' }));
  const invalid = [null, { ...order, id: 'unrelated-offer', status: 'applied' },
    ...[{ points: 0 }, { points: '20' }, { points: 1.5 }, { points: 1000001 }, { units: -1 }, { units: 1000001 },
      { requestId: 'not-a-uuid' }, { requestId: uuid(1) + '\n' }, { requestId: 12 }, { status: 'rejected' }, { status: 'unknown' }]
      .map(p => ({ ...asReceipt(order), ...p }))];
  const f = fixture(t, [{ ...quote({ orders: [...invalid, ...recent] }), private: 'private-top-level' }]);
  const result = await f.run('exchangeInfo');
  const q = result.result.exchange;
  assert.equal(result.ok, true);
  assert.equal(q.orders.length, 20);
  assert.deepEqual(q.orders, recent.slice(0, 20).map(o => asReceipt(o, o.status)));
  assert.equal(q.pending, true);
  assert.equal(q.canExchange, true, 'pending is a warning, not a local blocker');
  assert.equal(q.reason, '');
  assert.match(q.warning, /处理中/);
  assert.match(result.message, /处理中/);
  assert.doesNotMatch(JSON.stringify(result), /private-|unrelated-offer|forum=/);
  for (const row of q.orders) assert.deepEqual(Object.keys(row).sort(), ['id', 'points', 'requestId', 'status', 'units']);
});

test('same-day applied, pending and refunded orders are recovered without POST even with zero balance and changed offers', async t => {
  t.mock.method(Date, 'now', () => at);
  for (const status of ['applied', 'pending', 'refunded']) {
    const first = fixture(t, [signed, quote(), call => Response.json({ ...JSON.parse(call.body), status })]);
    const a = await first.run();
    const original = postedOrder(first.calls);
    const second = fixture(t, [signed, quote({ account: { available: 0 },
      offer: { maxPoints: 0, enabled: false, linked: false, pending: true, rate: 17 }, orders: [asReceipt(original, status)] })]);
    const b = await second.run();
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(b.result.autoExchange.ok, status === 'applied');
    assert.equal(b.result.autoExchange.status, status);
    assert.equal(b.result.autoExchange.requestId, expectedId());
    assert.equal(b.result.autoExchange.points, original.points);
    assert.equal(b.result.autoExchange.units, original.units);
    assert.equal(b.result.autoExchange.reused, true);
    assert.equal(exchangePosts(first.calls).length, 1);
    assert.equal(exchangePosts(second.calls).length, 0);
  }
});

test('ambiguous automatic POSTs never loop or use a new UUID when the quote changes', async t => {
  t.mock.method(Date, 'now', () => at);
  const ambiguous = [() => { throw Error('network timeout'); }, () => new Response('oops', { status: 503 }),
    call => Response.json({ ...JSON.parse(call.body), requestId: uuid(999), status: 'applied' }),
    call => Response.json({ ...JSON.parse(call.body), units: 1, status: 'applied' }),
    call => Response.json({ ...JSON.parse(call.body), status: 'unknown' })];
  for (const post of ambiguous) {
    const ids = [];
    for (const rate of [10, 17]) {
      const f = fixture(t, [signed, quote({ account: { available: rate * 3 }, offer: { rate } }), post],
        { ...site(), options: { autoExchange: true, retryCount: 5 } });
      const result = await f.run();
      assert.equal(result.ok, true);
      assert.equal(result.attempts, 1);
      assert.equal(result.result.autoExchange.status, 'unconfirmed');
      assert.equal(result.result.autoExchange.ok, false);
      assert.equal(exchangePosts(f.calls).length, 1);
      assert.equal(f.calls.length, 3);
      ids.push(postedOrder(f.calls).requestId);
    }
    assert.deepEqual(ids, [expectedId(), expectedId()]);
  }
});

test('a receipt missing from the recent page relies on upstream UUID dedupe, never a new id after rejection', async t => {
  t.mock.method(Date, 'now', () => at);
  let accepted, spent = 0;
  const acceptThenLoseResponse = call => { accepted = JSON.parse(call.body); spent++; throw Error('lost response after commit'); };
  const first = fixture(t, [signed, quote(), acceptThenLoseResponse]);
  assert.equal((await first.run()).result.autoExchange.status, 'unconfirmed');
  for (const rate of [10, 11, 12]) {
    const next = fixture(t, [signed, quote({ offer: { rate }, orders: [] }), call => {
      const incoming = JSON.parse(call.body);
      assert.equal(incoming.requestId, accepted.requestId);
      if (incoming.points === accepted.points && incoming.units === accepted.units) {
        return Response.json({ ...accepted, status: 'applied' });
      }
      return Response.json({ error: 'idempotency payload mismatch' }, { status: 409 });
    }]);
    const result = await next.run();
    assert.equal(result.ok, true);
    assert.equal(result.result.autoExchange.status, rate === 10 ? 'applied' : 'rejected');
    assert.equal(postedOrder(next.calls).requestId, expectedId());
    assert.equal(exchangePosts(next.calls).length, 1);
  }
  assert.equal(spent, 1);
});

test('concurrent channels/process-equivalent invocations for one account use the same upstream UUID', async t => {
  t.mock.method(Date, 'now', () => at);
  const ledger = new Map();
  let spent = 0;
  const deduplicatingUpstream = call => {
    const incoming = JSON.parse(call.body), previous = ledger.get(incoming.requestId);
    if (previous) return Response.json({ error: 'idempotency payload mismatch' }, { status: 409 });
    spent++;
    ledger.set(incoming.requestId, incoming);
    return Response.json({ ...incoming, status: 'applied' });
  };
  const a = fixture(t, [signed, quote(), deduplicatingUpstream], { ...site(), id: 'worker-channel' });
  const b = fixture(t, [signed, quote({ offer: { rate: 17 } }), deduplicatingUpstream],
    { ...site('true'), id: 'gha-channel', baseUrl: origin + '/account/growth/', auth: { cookie: 'forum=another-session' } });
  const results = await Promise.all([a.run(), b.run()]);
  assert.ok(results.every(r => r.ok));
  assert.deepEqual(results.map(r => r.result.autoExchange.status).sort(), ['applied', 'rejected']);
  assert.equal(spent, 1);
  assert.equal(postedOrder(a.calls).requestId, expectedId());
  assert.equal(postedOrder(b.calls).requestId, expectedId());
  assert.equal(exchangePosts(a.calls).length, 1);
  assert.equal(exchangePosts(b.calls).length, 1);
});

test('a pending original is read-only but does not locally block the next Beijing day or a new manual order', async t => {
  let clock = Date.parse('2026-12-15T15:59:59Z');
  t.mock.method(Date, 'now', () => clock);
  const first = fixture(t, [signed, quote(), call => Response.json({ ...JSON.parse(call.body), status: 'pending' })]);
  assert.equal((await first.run()).result.autoExchange.status, 'pending');
  const original = postedOrder(first.calls), oldReceipt = asReceipt(original, 'pending');
  clock = Date.parse('2026-12-15T16:00:00Z');
  const next = fixture(t, [signed, quote({ offer: { pending: true }, orders: [oldReceipt] }), applied]);
  assert.equal((await next.run()).result.autoExchange.status, 'applied');
  assert.equal(original.requestId, expectedId(accountId, '2026-12-15'));
  assert.equal(postedOrder(next.calls).requestId, expectedId(accountId, '2026-12-16'));
  assert.notEqual(original.requestId, postedOrder(next.calls).requestId);
  const manual = fixture(t, [quote({ offer: { pending: true }, orders: [oldReceipt] }), applied]);
  assert.equal((await manual.run('exchange', { order })).result.exchange.status, 'applied');
  assert.equal(exchangePosts(manual.calls).length, 1);
  const originalQuery = fixture(t, [quote({ account: { available: 0 }, offer: { pending: true, enabled: false }, orders: [oldReceipt] })]);
  assert.equal((await originalQuery.run('exchange', { order: original })).result.exchange.status, 'pending');
  assert.equal(exchangePosts(originalQuery.calls).length, 0);
});

test('inconsistent same-day receipts never cause an automatic POST or a replacement UUID', async t => {
  t.mock.method(Date, 'now', () => at);
  const original = { ...asReceipt(order), requestId: expectedId() };
  const badRecords = [
    [{ ...original, status: 'unknown' }], [{ ...original, id: 'another-product' }],
    [{ ...original, points: 0 }], [{ ...original, units: '200' }],
    [original, { ...original, units: 201 }], [original, { ...original, status: 'refunded' }],
  ];
  for (const orders of badRecords) {
    const f = fixture(t, [signed, quote({ orders })]);
    const result = await f.run();
    assert.equal(result.ok, true);
    assert.equal(result.result.autoExchange.status, 'unconfirmed');
    assert.equal(result.result.autoExchange.requestId, expectedId());
    assert.match(result.message, /原单信息不一致/);
    assert.equal(exchangePosts(f.calls).length, 0);
  }
});

test('unavailable, unaffordable and malformed quotes or GET failures never fail or retry a successful check-in', async t => {
  t.mock.method(Date, 'now', () => at);
  for (const patch of [{ account: { available: 0 } }, { offer: { maxPoints: 0 } }, { offer: { enabled: false } },
    { offer: { online: false } }, { offer: { linked: false } }, { offer: { minLevel: 2 } }]) {
    const f = fixture(t, [signed, quote(patch)]);
    const result = await f.run();
    assert.equal(result.ok, true);
    assert.equal(result.result.autoExchange.status, 'skipped');
    assert.equal(result.result.autoExchange.requestId, expectedId());
    assert.equal(exchangePosts(f.calls).length, 0);
  }
  for (const reply of [() => { throw Error('quote timeout'); }, new Response(null, { status: 401 }),
    new Response('unavailable', { status: 503 }), {}, quote({ offer: { rate: 0 } }), quote({ offer: { maxPoints: '100' } }),
    quote({ account: { available: -1 } }), quote({ account: { level: 0 } }), quote({ account: { userId: '' } })]) {
    const f = fixture(t, [Response.json(signed, { headers: { 'Set-Cookie': 'forum=checked; Path=/' } }), reply],
      { ...site(), options: { autoExchange: true, retryCount: 5 } });
    const result = await f.run();
    assert.equal(result.ok, true);
    assert.equal(result.result.success, true);
    assert.equal(result.result.autoExchange.status, 'failed');
    assert.equal(result.result.autoExchange.ok, false);
    assert.equal(result.tokens.cookie, 'forum=checked');
    assert.equal(result.attempts, 1);
    assert.equal(f.calls.length, 2);
  }
});

test('manual exchanges still reject account/rate/bounds changes and scope credentials to the forum', async t => {
  for (const pre of [quote({ account: { userId: 'different-account' } }), quote({ account: { available: 1 } }),
    quote({ offer: { rate: 11 } }), quote({ offer: { maxPoints: 19 } }), quote({ offer: { linked: false } })]) {
    const f = fixture(t, [pre]);
    assert.equal((await f.run('exchange', { order })).ok, false);
    assert.equal(exchangePosts(f.calls).length, 0);
  }
  for (const channel of [{ ...site(), baseUrl: 'https://www.12zx.net.attacker.test' }, { ...site(), auth: {} }]) {
    const f = fixture(t, [], channel);
    assert.equal((await f.run()).ok, false);
    assert.equal((await f.run('exchange', { order })).ok, false);
    assert.equal(f.calls.length, 0);
  }
  t.mock.method(Date, 'now', () => at);
  const other = fixture(t, [signed, quote({ account: { userId: 'different-account' } }), applied]);
  assert.equal((await other.run()).ok, true);
  assert.equal(postedOrder(other.calls).expectedUserId, 'different-account');
  assert.equal(postedOrder(other.calls).requestId, expectedId('different-account'));
  assert.notEqual(postedOrder(other.calls).requestId, expectedId());
});

test('auto runs only after the final check-in retry; an exchange failure cannot start another check-in attempt', async t => {
  t.mock.method(Date, 'now', () => at);
  const f = fixture(t, [unsigned, new Response(null, { status: 503 }), unsigned,
    unsigned, claimed, quote(), new Response('lost exchange response', { status: 503 })],
  { ...site(), options: { autoExchange: true, retryCount: 1 } });
  let sleeps = 0;
  const result = await f.run('checkin', {}, { sleep: async () => { sleeps++; } });
  assert.equal(result.ok, true);
  assert.equal(result.result.success, true);
  assert.equal(result.result.autoExchange.status, 'unconfirmed');
  assert.equal(result.attempts, 2);
  assert.equal(result.maxAttempts, 2);
  assert.equal(sleeps, 1);
  assert.equal(f.calls.filter(c => c.url.endsWith('/api/users/me/checkin')).length, 2);
  assert.equal(exchangePosts(f.calls).length, 1);
});

test('a hashing failure fails closed without falling back to a random order or losing the latest Cookie', async t => {
  t.mock.method(Date, 'now', () => at);
  t.mock.method(crypto.subtle, 'digest', async () => { throw Error('hash unavailable'); });
  const f = fixture(t, [signed, Response.json(quote(), { headers: { 'Set-Cookie': 'forum=quoted; Path=/' } })]);
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.equal(result.result.autoExchange.status, 'failed');
  assert.match(result.result.autoExchange.message, /固定订单号/);
  assert.equal(result.tokens.cookie, 'forum=quoted');
  assert.equal(exchangePosts(f.calls).length, 0);
});
