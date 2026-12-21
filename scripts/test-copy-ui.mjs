import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { test } from "node:test";

const html = readFileSync(new URL("../src/ui.html", import.meta.url), "utf8");

function source(name) {
  const start = html.indexOf(`    function ${name}(`);
  assert.ok(start >= 0, name);
  return html.slice(start, html.indexOf("\n    }", start) + 6);
}

test("channel cards expose an explicit copy action without removing existing actions", () => {
  assert.match(html, /data-act="copy" class="secondary"[^>]*>复制<\/button>/);
  assert.match(html, /data-act="keepaliveTest"/);
  assert.match(html, /if \(act === "copy"\)/);
  assert.match(html, /channelCopyDraft && channelModalCopyId === ch\.id/);
});

test("duplicating a channel creates a new draft, preserves credentials, and clears runtime state", () => {
  const original = {
    id: "original",
    name: "林夕账号",
    type: "sub2api",
    baseUrl: "https://example.test",
    auth: { username: "user-1", password: "pass-1" },
    options: { runner: "gha_api", checkinTime: "08:30" },
    lastResult: { ok: true },
    lastCheckinResult: { at: 1 },
    lastCheckinAttempt: { at: 2 },
    quotaInfo: { quota: 3 },
    usageInfo: { lastUsedAt: 4 },
    keepaliveInfo: { status: "ready" },
  };
  const existingCopy = { id: "existing", name: "林夕账号 - 副本" };
  const context = {
    channels: [original, existingCopy],
    channelCopyDraft: null,
    uid: () => "copy-id",
    log() {},
    openChannelModal(channel, options) {
      context.opened = { channel, options };
    },
  };
  vm.createContext(context);
  vm.runInContext(`${source("copyChannelName")}\n${source("duplicateChannel")}\nthis.run = duplicateChannel;`, context);

  context.run(original);

  assert.equal(context.channels.length, 2, "copy stays a draft until save");
  assert.equal(context.opened.options.copy, true);
  assert.equal(context.opened.channel.id, "copy-id");
  assert.equal(context.opened.channel.name, "林夕账号 - 副本 2");
  assert.notEqual(context.opened.channel.auth, original.auth);
  assert.notEqual(context.opened.channel.options, original.options);
  assert.equal(JSON.stringify(context.opened.channel.auth), JSON.stringify(original.auth));
  assert.equal(JSON.stringify(context.opened.channel.options), JSON.stringify(original.options));
  for (const key of ["lastResult", "lastCheckinResult", "lastCheckinAttempt", "quotaInfo", "usageInfo", "keepaliveInfo"]) {
    assert.equal(context.opened.channel[key], undefined, `${key} must not be copied`);
  }
  assert.equal(original.lastResult.ok, true, "original runtime state remains untouched");
  assert.equal(context.channelCopyDraft.id, "copy-id");
});

console.log("PASS explicit channel copy flow");
