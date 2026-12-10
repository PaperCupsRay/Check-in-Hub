import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { test } from "node:test";
import { listAdapters } from "../src/adapters/index.js";
import { normalizeCookie } from "../src/cookies.js";

const html = readFileSync(new URL("../src/ui.html", import.meta.url), "utf8");
function source(name) {
  const start = html.indexOf(`    function ${name}(`);
  assert.ok(start >= 0, name);
  return html.slice(start, html.indexOf("\n    }", start) + 6);
}
function render(adapter) {
  const box = { innerHTML: "" };
  const context = vm.createContext({ $: () => box, adapterOf: () => adapter, currentType: () => adapter.id });
  vm.runInContext(source("escapeHtml") + source("renderFields") + "\nrenderFields();", context);
  return box.innerHTML;
}
function secret(value = "  fixture secret  ") {
  const button = { textContent: "显示", pressed: "false", setAttribute(key, value) { assert.equal(key, "aria-pressed"); this.pressed = value; } };
  const input = { type: "password", value, closest: () => ({ querySelector: () => button }) };
  return { input, button };
}
const controls = vm.runInNewContext(source("setSecretVisibility") + source("concealSecrets") + "\n({ setSecretVisibility, concealSecrets })");

test("access password starts concealed, with a native labelled toggle and autocomplete", () => {
  const input = html.match(/<input\b[^>]*\bid="accessPassword"[^>]*>/)?.[0];
  assert.match(input, /type="password"/);
  assert.match(input, /data-secret-input/);
  assert.match(input, /autocomplete="current-password"/);
  const button = html.match(/<button\b[^>]*aria-controls="accessPassword"[^>]*>/)?.[0];
  for (const attribute of ['type="button"', 'aria-label="显示/隐藏访问密码"', 'aria-pressed="false"', "data-secret-toggle"]) assert.ok(button.includes(attribute));
});

test("all adapter password fields, including shared proxy credentials, get isolated controls", () => {
  for (const adapter of listAdapters()) {
    const output = render(adapter), fields = adapter.fields.filter(field => field.key !== "baseUrl");
    const inputs = [...output.matchAll(/<input\b[^>]*data-secret-input[^>]*>/g)];
    assert.equal(inputs.length, fields.filter(field => field.type === "password").length, adapter.id);
    assert.ok(inputs.some(([tag]) => tag.includes('data-field="options.proxyUrl"')), adapter.id);
    assert.equal([...output.matchAll(/data-secret-toggle/g)].length, inputs.length);
    const ids = [...output.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
    assert.equal(new Set(ids).size, ids.length);
    for (const [tag] of inputs) {
      const id = tag.match(/\bid="([^"]+)"/)[1];
      assert.ok(output.includes(`<label for="${id}">`));
      assert.ok(output.includes(`aria-controls="${id}"`));
      assert.match(tag, /type="password"/);
      assert.match(tag, /spellcheck="false"/);
    }
  }
});

test("schema labels and placeholders cannot inject markup into secret controls", () => {
  const output = render({ fields: [{ key: 'auth.x" bad="x', type: "password", label: '<img src=x> "test"', placeholder: '" onfocus="bad()' }] });
  assert.ok(!output.includes("<img"));
  assert.ok(!output.includes('placeholder="" onfocus='));
  assert.ok(output.includes("&lt;img"));
  assert.ok(output.includes("&quot;"));
});

test("toggling preserves the exact value, affects only its own field and updates accessible state", () => {
  const first = secret(), second = secret("");
  controls.setSecretVisibility(first.input, true);
  assert.equal(first.input.type, "text");
  assert.equal(first.input.value, "  fixture secret  ");
  assert.equal(first.button.pressed, "true");
  assert.equal(first.button.textContent, "隐藏");
  assert.equal(second.input.type, "password");
  controls.concealSecrets({ querySelectorAll: () => [first.input, second.input] });
  for (const control of [first, second]) {
    assert.equal(control.input.type, "password");
    assert.equal(control.button.pressed, "false");
    assert.equal(control.button.textContent, "显示");
  }
  assert.equal(first.input.value, "  fixture secret  ");
  assert.equal(second.input.value, "");
});

test("saving revealed and concealed account passwords preserves spaces while normalizing tokens and Cookie", () => {
  for (const type of ["password", "text"]) {
    const nodes = { editId: { value: "fixture" }, name: { value: "fixture" }, baseUrl: { value: "https://fixture.invalid/" },
      channelEnabled: { checked: true }, runnerSel: { value: "worker" }, tsSiteKey: { value: "" }, rcCheck: { checked: false } };
    const values = { "auth.password": "  fixture phrase  ", "auth.token": " token ", "auth.cookie": "Cookie: fixture=value;" };
    const fields = Object.entries(values).map(([key, value]) => ({ type, value, getAttribute: () => key }));
    const context = vm.createContext({ $: id => nodes[id], currentType: () => "newapi", document: { querySelectorAll: () => fields },
      normalizeCookieInput: normalizeCookie });
    const result = vm.runInContext(source("setByPath") + source("readForm") + "\nreadForm();", context);
    assert.equal(result.auth.password, values["auth.password"]);
    assert.equal(result.auth.token, "token");
    assert.equal(result.auth.cookie, normalizeCookie(values["auth.cookie"]));
    assert.ok(!JSON.stringify(result).includes("secret-toggle"));
  }
});

test("closing the editor and changing auth gate state conceal their sensitive fields", () => {
  const events = [], nodes = {};
  for (const id of ["channelModal", "modalBackdrop", "authGate", "appRoot", "btnLogout", "authError"]) nodes[id] = {
    style: {}, classList: { add() {}, remove() {} }, querySelectorAll: () => [],
  };
  const doc = {};
  const context = vm.createContext({ $: id => nodes[id], concealSecrets: root => events.push(root), document: doc, authState: { authRequired: true } });
  vm.runInContext(source("closeChannelModal") + source("showGate") + '\ncloseChannelModal();showGate(true);showGate(false);', context);
  assert.deepEqual(events, [nodes.channelModal, doc, nodes.authGate]);
});

test("recently updated is the default and sorts edits independently of recent execution", () => {
  assert.match(html, /<option value="updated" selected>最近更新<\/option>/);
  assert.match(html, /let sortBy = "updated"/);
  const channels = [
    { id: "old", name: "Z", type: "newapi", updatedAt: 100, lastResult: { at: 900 } },
    { id: "new", name: "A", type: "sub2api", updatedAt: 200, lastResult: { at: 10 } },
    { id: "legacy-1", name: "Z legacy", type: "newapi" }, { id: "legacy-2", name: "A legacy", type: "newapi" },
  ];
  const context = vm.createContext({ channels, filterType: "", sortBy: "updated" });
  const getVisible = vm.runInContext(source("getVisibleChannels") + "\ngetVisibleChannels", context);
  assert.deepEqual(Array.from(getVisible(), ch => ch.id), ["new", "old", "legacy-1", "legacy-2"]);
  channels[0].updatedAt = 300;
  assert.equal(getVisible()[0].id, "old");
  context.sortBy = "recent"; assert.equal(getVisible()[0].id, "old");
  context.filterType = "sub2api"; assert.deepEqual(Array.from(getVisible(), ch => ch.id), ["new"]);
  assert.deepEqual(channels.map(ch => ch.id), ["old", "new", "legacy-1", "legacy-2"]);
});
