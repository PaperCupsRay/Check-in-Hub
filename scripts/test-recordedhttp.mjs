import assert from "node:assert/strict";
import { test } from "node:test";
import { listAdapters, runAction } from "../src/adapters/index.js";
import { withChannelTransport } from "../src/channel-transport.js";

const baseUrl = "https://recorded.example";
const api = {
  status: { method: "GET", path: "/api/checkin/status", fields: { checkedIn: "data.claims[].claimed_today", balance: "data.balance" } },
  checkin: { method: "POST", path: "/api/checkin/daily", contentType: "application/x-www-form-urlencoded",
    body: { access_token: "{{secret:token}}", csrf_token: "{{secret:csrf_token}}", source: "recorded" }, fields: { reward: "data.reward" } },
  balance: { method: "GET", path: "/api/user/balance", fields: { balance: "data.balance" } },
};
function makeChannel({ recordedApi = api, claimed = false, auth = {} } = {}, transport) {
  return withChannelTransport({ type: "recordedhttp", baseUrl, name: "Record Test", auth: {
    accessToken: "fixture-access", cookie: "session=fixture-cookie", requestHeaders: { "x-csrf-token": "fixture-header-csrf", ...auth.requestHeaders },
    recordedSecrets: { token: "fixture-body-token", csrf_token: "fixture-form-csrf", ...auth.recordedSecrets }, ...auth,
  }, options: { retryCount: 0, recordedApi } }, transport);
}

const statusPayload = claimed => ({ data: { claims: [{ claimed_today: claimed }], balance: claimed ? 15 : 12 } });

test("recordedhttp is registered and executes observed form route with auth/template fields", async () => {
  assert.ok(listAdapters().some(adapter => adapter.id === "recordedhttp"));
  const calls = [];
  let statusCount = 0;
  const channel = makeChannel({}, async (url, init) => {
    const target = new URL(url);
    const headers = new Headers(init.headers);
    calls.push({ method: init.method, url: target.href, path: target.pathname, headers, body: init.body });
    assert.equal(target.origin, baseUrl, "all replayed requests stay on the configured origin");
    if (target.pathname.endsWith("/status")) return Response.json(statusPayload(++statusCount > 1));
    if (target.pathname.endsWith("/daily")) return Response.json({ success: true, data: { reward: 3 } });
    assert.fail("unexpected route");
  });
  const result = await runAction("recordedhttp", "checkin", channel);
  assert.equal(result.ok, true);
  assert.equal(result.result.reward, 3);
  assert.equal(result.result.balance, 15);
  assert.deepEqual(calls.map(call => `${call.method} ${call.path}`), [
    "GET /api/checkin/status", "POST /api/checkin/daily", "GET /api/checkin/status",
  ]);
  const submit = calls[1];
  assert.equal(submit.headers.get("authorization"), "Bearer fixture-access");
  assert.equal(submit.headers.get("cookie"), "session=fixture-cookie");
  assert.equal(submit.headers.get("x-csrf-token"), "fixture-header-csrf");
  assert.match(submit.headers.get("content-type"), /^application\/x-www-form-urlencoded/);
  assert.deepEqual([...new URLSearchParams(submit.body).entries()], [
    ["access_token", "fixture-body-token"], ["csrf_token", "fixture-form-csrf"], ["source", "recorded"],
  ]);
});

test("recordedhttp skips the recorded write after GET status confirms already checked in", async () => {
  const calls = [];
  const channel = makeChannel({ claimed: true }, async (url, init) => {
    calls.push({ method: init.method, path: new URL(url).pathname });
    return Response.json(statusPayload(true));
  });
  const result = await runAction("recordedhttp", "checkin", channel);
  assert.equal(result.ok, true);
  assert.equal(result.result.alreadyCheckedIn, true);
  assert.deepEqual(calls, [{ method: "GET", path: "/api/checkin/status" }]);
});

test("recordedhttp maps balance fields and supports captured non-Bearer authorization", async () => {
  let seen;
  const channel = makeChannel({ auth: { accessToken: "", token: "", requestHeaders: { authorization: "Basic fixture-basic" } } },
    async (url, init) => {
      seen = { url: new URL(url), headers: new Headers(init.headers), method: init.method };
      return Response.json({ data: { balance: 42.5 } });
    });
  const result = await runAction("recordedhttp", "me", channel);
  assert.equal(result.ok, true);
  assert.equal(result.user.balance, 42.5);
  assert.equal(seen.method, "GET");
  assert.equal(seen.headers.get("authorization"), "Basic fixture-basic");
  assert.equal(seen.url.pathname, "/api/user/balance");
});

test("recordedhttp refuses missing, unsafe, or unobserved write routes without network calls", async () => {
  const badApis = [
    { ...api, status: { method: "POST", path: "/api/checkin/status" } },
    { ...api, checkin: { ...api.checkin, method: "PATCH" } },
    { ...api, checkin: { ...api.checkin, path: "https://attacker.example/claim" } },
    { ...api, checkin: undefined },
  ];
  for (const recordedApi of badApis) {
    let calls = 0;
    const channel = makeChannel({ recordedApi }, async () => { calls++; return Response.json({}); });
    const result = await runAction("recordedhttp", "checkin", channel);
    assert.equal(result.ok, false);
    assert.equal(calls, 0);
  }
});

test("recordedhttp restores JSON and query secrets without leaking them to returned results", async () => {
  const recordedApi = { ...api, status: { method: "GET", path: "/api/checkin/status?session={{secret:query_session}}" },
    checkin: { method: "PUT", path: "/api/checkin/daily", contentType: "application/json", body: { session_token: "{{secret:session_token}}", mode: "daily" } } };
  let checked = false;
  const calls = [];
  const channel = makeChannel({ recordedApi, auth: { recordedSecrets: { query_session: "fixture & value", session_token: "json-body-fixture" } } }, async (url, init) => {
    calls.push({ url: new URL(url), init });
    if (init.method === "PUT") {
      assert.deepEqual(JSON.parse(init.body), { session_token: "json-body-fixture", mode: "daily" });
      assert.equal(new Headers(init.headers).get("content-type"), "application/json");
      checked = true;
      return Response.json({ ok: true, reward: 3, token: "response-must-not-return" });
    }
    assert.equal(new URL(url).searchParams.get("session"), "fixture & value");
    return Response.json({ claimed_today: checked, balance: 12 });
  });
  const result = await runAction("recordedhttp", "checkin", channel);
  assert.equal(result.ok, true);
  assert.equal(calls.length, 3);
  assert.doesNotMatch(JSON.stringify(result), /json-body-fixture|response-must-not-return|fixture-access|fixture-cookie/);
});

test("recordedhttp does not treat a failed business response and zero reward as success", async () => {
  let writes = 0;
  const channel = makeChannel({}, async (_url, init) => {
    if (init.method === "POST") {
      writes++;
      return Response.json({ success: false, code: 400, amount: 0, message: "must-not-echo-credentials" });
    }
    return Response.json(statusPayload(false));
  });
  const result = await runAction("recordedhttp", "checkin", channel);
  assert.equal(result.ok, false);
  assert.equal(writes, 1);
  assert.doesNotMatch(JSON.stringify(result), /must-not-echo-credentials/);
});

test("recordedhttp never tries password login or guesses routes after expired authentication", async () => {
  const calls = [];
  const channel = makeChannel({}, async (url, init) => {
    calls.push(`${init.method} ${new URL(url).pathname}`);
    return Response.json({ success: false, message: "auth-must-not-echo" }, { status: 401 });
  });
  const result = await runAction("recordedhttp", "checkin", channel);
  assert.equal(result.ok, false);
  assert.deepEqual(calls, ["GET /api/checkin/status"]);
  const login = await runAction("recordedhttp", "login", channel);
  assert.equal(login.ok, false);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /auth-must-not-echo/);
});
