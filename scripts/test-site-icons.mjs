import assert from "node:assert/strict";
import { test } from "node:test";
import { findSiteIconUrls, getSiteIconResponse, normalizeSiteOrigin, SITE_ICON_PREFIX } from "../src/site-icons.js";
import { loadWorker, memoryKV } from "./test-helpers.mjs";

const site = "https://channel.example.com";
const image = () => new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', { headers: { "content-type": "image/svg+xml" } });
const html = body => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });

test("icon declarations prefer same-origin icons and reject non-public destinations", () => {
  assert.equal(normalizeSiteOrigin(site + "/path?private=1"), site);
  for (const u of ["http://localhost", "http://0x7f000001", "http://[::1]", "https://host.local", "http://169.254.169.254", "https://user:pass@channel.example.com", site + ":3000", "data:image/png,foo"]) assert.equal(normalizeSiteOrigin(u), "");
  assert.deepEqual(findSiteIconUrls(`<link rel=apple-touch-icon href='/apple.png'><link rel='icon' href='//external.example.com/x'>
    <link href="a.png?a=1&amp;b=2" rel="shortcut ICON"><link rel=icon href=//channel.example.com/logo.svg>`, site + "/folder/"),
    [site + "/folder/a.png?a=1&b=2", site + "/logo.svg", site + "/apple.png", site + "/favicon.ico"]);
});

test("panel icons use only saved origins and cache anonymously, separate from channel data", async t => {
  const worker = (await loadWorker()).default;
  const saved = [{ baseUrl: site + "/private", auth: { token: "fixture" } }];
  const kv = memoryKV({ channels: saved });
  const env = { CHECKIN_KV: kv, ACCESS_PASSWORD: "fixture" };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, init });
    return url === site + "/" ? html('<link rel="icon" href="/logo.svg">') : image();
  });
  const call = (origin, login = true) => worker.fetch(new Request(`https://hub.example.com/api/site-icon?origin=${encodeURIComponent(origin)}`, {
    headers: login ? { "X-Access-Password": env.ACCESS_PASSWORD } : {},
  }), env);
  assert.equal((await call(site, false)).status, 401);
  assert.equal((await call("https://unsaved.example.com")).status, 404);
  assert.equal(calls.length, 0);
  for (const origin of [site, site + "/other"]) {
    const r = await call(origin);
    assert.equal(r.headers.get("Content-Type"), "image/svg+xml");
    assert.match(r.headers.get("Content-Security-Policy"), /sandbox/);
    assert.match(await r.text(), /^<svg/);
  }
  assert.deepEqual(calls.map(c => c.url), [site + "/", site + "/logo.svg"]);
  for (const { init } of calls) {
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "manual");
    assert.deepEqual(Object.keys(init.headers), ["Accept"]);
  }
  assert.equal(kv.writes.length, 1);
  assert.ok(kv.writes[0].key.startsWith(SITE_ICON_PREFIX));
  assert.deepEqual(kv.read("channels"), saved);
});

test("blocked pages, invalid images and redirects fall back, negative cache expires", async () => {
  const kv = memoryKV(), urls = [];
  const broken = async url => {
    urls.push(url);
    if (url.endsWith("/")) return html('<link rel="icon" href="/redirect"><link rel="icon" href="/large">');
    if (url.endsWith("/redirect")) return Response.redirect("https://external.example.com/icon");
    if (url.endsWith("/large")) return new Response(new Uint8Array(131073), { headers: { "content-type": "image/png" } });
    return new Response("<html>", { headers: { "content-type": "image/png" } });
  };
  for (const at of [0, 100]) assert.equal((await getSiteIconResponse(site, kv, broken, at)).status, 404);
  assert.deepEqual(urls, [site + "/", site + "/redirect", site + "/large", site + "/favicon.ico"]);
  const recovered = await getSiteIconResponse(site, kv, async u => u.endsWith(".ico") ? image() : new Response(null, { status: 403 }), 901000);
  assert.equal(recovered.status, 200);
});

test("an embedded image needs no second request and cannot set a non-image content type", async () => {
  const calls = [];
  const response = await getSiteIconResponse(site, null, async url => {
    calls.push(url);
    return html(`<link rel=icon href="data:text/html;base64,${btoa('<html>')}"><link rel="icon" href="data:image/svg+xml;base64,${btoa('<svg/>')}">`);
  });
  assert.deepEqual(calls, [site + "/"]);
  assert.equal(response.headers.get("content-type"), "image/svg+xml");
  assert.equal(await response.text(), "<svg/>");
});
