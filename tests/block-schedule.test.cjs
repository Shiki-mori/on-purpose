const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const plain = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const popupUrl = "chrome-extension://test/src/popup/popup.html";

function setup(time = "2026-10-28T02:00:00+08:00") {
  const state = { now: Date.parse(time), rules: [], alarms: {}, updates: [], tabs: [], notifications: [] };
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [state.now])); }
    static now() { return state.now; }
  }
  let listener;
  let context;
  function reply(callback, value, error) {
    context.chrome.runtime.lastError = error ? { message: error } : null;
    callback(plain(value));
    context.chrome.runtime.lastError = null;
  }
  function area(key) {
    return {
      get(name, callback) { reply(callback, state[key] ? { [name]: state[key] } : {}); },
      set(payload, callback) {
        state[key] = plain(Object.values(payload)[0]);
        reply(callback);
      }
    };
  }
  context = vm.createContext({ URL, Date: Clock, crypto: { randomUUID }, console: { warn() {} }, chrome: {
    runtime: {
      lastError: null,
      getURL: file => "chrome-extension://test/" + file,
      onMessage: { addListener(fn) { listener = fn; } },
      sendMessage(message, callback) { state.notifications.push(message); reply(callback); }
    },
    storage: { local: area("local"), session: area("session") },
    declarativeNetRequest: {
      getDynamicRules(callback) { reply(callback, state.rules); },
      updateDynamicRules(change, callback) {
        if (state.ruleFails) return reply(callback, undefined, "rule failed");
        state.rules = state.rules.filter(rule => !change.removeRuleIds.includes(rule.id)).concat(plain(change.addRules));
        reply(callback);
      }
    },
    alarms: {
      get(name, callback) { reply(callback, state.alarms[name]); },
      create(name, options, callback) {
        state.alarms[name] = { ...plain(options), scheduledTime: options.when || state.now + 60000 };
        reply(callback);
      },
      clear(name, callback) { delete state.alarms[name]; reply(callback, true); }
    },
    tabs: {
      query(query, callback) { reply(callback, state.tabs); },
      get(id, callback) {
        const tab = state.tabs.find(tab => tab.id === id);
        reply(callback, tab, tab ? null : "No tab with id");
      },
      update(id, change, callback) {
        if (state.updateFails === id) return reply(callback, undefined, "update failed");
        const tab = state.tabs.find(tab => tab.id === id);
        Object.assign(tab, plain(change));
        delete tab.pendingUrl;
        state.updates.push({ id, ...plain(change) });
        reply(callback, tab);
      },
      sendMessage(id, message, callback) { reply(callback); }
    }
  } });
  for (const file of ["shared/constants.js", "shared/time.js", "shared/storage.js", "sites/bilibili.js", "sites/index.js", "background/runtime.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "../extension/src", file), "utf8"), context);
  }
  state.OP = context.OP;
  state.local = plain(state.OP.createInitialLocalState());
  state.session = plain(state.OP.createEmptySessionState());
  state.send = (message, sender = { url: popupUrl }) => new Promise(resolve => listener(message, sender, resolve));
  state.at = time => { state.now = Date.parse(time); };
  return state;
}

test("固定时段 00:05–08:00 含开始不含结束，忽略传入的旧时段和关闭开关", () => {
  const { OP } = setup();
  const fixed = { enabled: true, start: "00:05", end: "08:00" };
  for (const [time, active, next] of [
    ["2026-10-27T23:59:59.999+08:00", false, "2026-10-28T00:05:00+08:00"],
    ["2026-10-28T00:04:59.999+08:00", false, "2026-10-28T00:05:00+08:00"],
    ["2026-10-28T00:05:00+08:00", true, "2026-10-28T08:00:00+08:00"],
    ["2026-10-28T07:59:59.999+08:00", true, "2026-10-28T08:00:00+08:00"],
    ["2026-10-28T08:00:00+08:00", false, "2026-10-29T00:05:00+08:00"]
  ]) {
    for (const stored of [undefined, fixed, { enabled: true, start: "23:00", end: "07:00" }, { enabled: false, start: "02:00", end: "07:00" }]) {
      const state = OP.blockScheduleState(stored, Date.parse(time));
      assert.equal(state.active, active);
      assert.equal(state.nextBoundary, Date.parse(next));
      assert.deepEqual(plain(state.schedule), fixed);
    }
  }
});

test("版本 6 升级只补禁用设置，重载和重复迁移保留自定义值", () => {
  const { OP } = setup();
  const old = plain(OP.createInitialLocalState());
  old.schemaVersion = 6;
  delete old.settings.blockSchedule;
  old.settings.firstIntervalMinutes = 19;
  old.purposes.splice(2, 1);
  old.records.push({ id: "keep", note: "保留" });
  const before = plain(old);
  const migrated = plain(OP.migrateLocalState(old));
  assert.deepEqual(old, before);
  assert.deepEqual(migrated.state, { ...before, schemaVersion: 7, settings: { ...before.settings, blockSchedule: { enabled: true, start: "00:05", end: "08:00" } } });
  migrated.state.settings.blockSchedule = { enabled: false, start: "23:30", end: "08:15" };
  assert.deepEqual(plain(OP.migrateLocalState(migrated.state)), { state: migrated.state, changed: false });
});

test("禁用切换所有匹配页，保留其他站、待离站导航及本地数据，清空会话", async () => {
  const s = setup();
  s.tabs = [
    { id: 1, url: "https://www.bilibili.com/" },
    { id: 2, url: "https://live.bilibili.com/1" },
    { id: 3, url: "https://search.bilibili.com/all" },
    { id: 4, url: "https://bilibili.com/" },
    { id: 5, url: "https://www.bilibili.com/video/a", pendingUrl: "https://example.com/" },
    { id: 6, url: "https://notbilibili.com/" },
    { id: 7, url: "http://www.bilibili.com/" }
  ];
  s.session.roundActive = true;
  s.session.purposePending = { 1: true };
  s.session.interrupt = { active: true, pending: { 2: true }, reason: "timer" };
  s.local.records.push({ id: "old", note: "保留" });
  s.local.snooze.until = s.now + 100000;
  const before = plain(s.local);
  await s.OP.reconcileBlock();
  assert.deepEqual(s.updates.map(tab => tab.id), [1, 2, 3, 4]);
  assert.ok(s.updates.every(tab => tab.url === "chrome-extension://test/src/blocked/blocked.html"));
  assert.deepEqual(s.local, before);
  assert.deepEqual(s.session, plain(s.OP.createEmptySessionState()));
  assert.equal(s.rules[0].action.redirect.extensionPath, "/src/blocked/blocked.html");
  assert.deepEqual(s.rules[0].condition.resourceTypes, ["main_frame"]);
  const pattern = new RegExp(s.rules[0].condition.regexFilter, "i");
  for (const tab of s.tabs.slice(4)) assert.equal(pattern.test(tab.pendingUrl || tab.url), false);
  assert.equal(pattern.test("https://www.bilibili.com.evil.com/"), false);
  assert.equal(pattern.test("https://BILIBILI.com:443/video/a"), true);
  assert.equal(s.alarms[s.OP.ALARM_BLOCK_BOUNDARY].scheduledTime, Date.parse("2026-10-28T08:00:00+08:00"));
});

test("消息入口拦截目的、跳过、打断与暂停；不产生记录，不信任消息中的 tabId", async () => {
  const s = setup();
  const sender = { url: "https://www.bilibili.com/", tab: { id: 1, url: "https://www.bilibili.com/" } };
  for (const type of ["content-ready", "purpose-select", "purpose-commit", "purpose-continue", "purpose-skip", "interrupt-commit", "interrupt-continue", "interrupt-close-tab", "snooze-set"]) {
    s.tabs = [{ id: 1, url: sender.url }, { id: 2, url: "https://example.com/" }];
    const response = await s.send({ type, url: sender.url, tabId: 2, minutes: 30 }, sender);
    assert.equal(response.blocked, true);
    assert.equal(response.showPurpose, false);
    assert.equal(s.tabs[1].url, "https://example.com/");
  }
  assert.equal(s.local.records.length, 0);
  assert.equal(s.local.snooze.until, null);
});

test("规则不影响其他 id，重复核对不重复添加；结束后清规则且不返回原页", async () => {
  const s = setup();
  s.rules = [{ id: 900, condition: {}, action: { type: "block" } }];
  s.tabs = [{ id: 1, url: "https://www.bilibili.com/video/test" }];
  await s.OP.reconcileBlock();
  assert.deepEqual(s.rules.map(rule => rule.id), [900, s.OP.BLOCK_RULE_ID]);
  await s.OP.reconcileBlock();
  assert.equal(s.rules.length, 2);
  s.at("2026-10-28T08:00:00+08:00");
  assert.equal((await s.OP.handleBlockGet()).block.active, false);
  assert.deepEqual(s.rules.map(rule => rule.id), [900]);
  assert.equal(s.updates.length, 1);
  assert.equal(s.tabs[0].url, "chrome-extension://test/src/blocked/blocked.html");
});

test("边界、错过整个时段和时钟调整按当前时间核对，存储中关闭的旧设置不生效", async () => {
  const s = setup("2026-10-28T00:04:00+08:00");
  s.local.settings.blockSchedule = { enabled: false, start: "23:00", end: "07:00" };
  await s.OP.reconcileBlock();
  assert.equal(s.rules.length, 0);
  s.at("2026-10-28T00:05:00+08:00");
  await s.OP.reconcileBlock();
  assert.equal(s.rules.length, 1);
  s.at("2026-10-28T08:00:00+08:00");
  await s.OP.reconcileBlock();
  assert.equal(s.rules.length, 0);
  s.tabs = [{ id: 1, url: "https://www.bilibili.com/" }];
  s.at("2026-10-30T08:00:00+08:00");
  await s.OP.reconcileBlock();
  assert.equal(s.updates.length, 0);
  s.at("2026-10-30T04:00:00+08:00");
  await s.OP.reconcileBlock();
  assert.equal(s.updates.length, 1);
});

test("规则失败仍切换标签页并报告失败，后续核对重试", async () => {
  const s = setup();
  s.ruleFails = true;
  s.tabs = [{ id: 1, url: "https://www.bilibili.com/" }];
  const response = await s.OP.handleBlockGet();
  assert.equal(response.ok, false);
  assert.equal(response.error, s.OP.COPY.blockLoadFailed);
  assert.equal(s.rules.length, 0);
  assert.equal(s.updates.length, 1);
  s.ruleFails = false;
  await s.OP.reconcileBlock();
  assert.equal(s.rules.length, 1);
});

test("一个标签页切换失败不阻碍其他页，后续核对重试", async () => {
  const s = setup();
  s.tabs = [{ id: 1, url: "https://www.bilibili.com/" }, { id: 2, url: "https://live.bilibili.com/" }];
  s.updateFails = 1;
  await s.OP.reconcileBlock();
  assert.deepEqual(s.updates.map(tab => tab.id), [2]);
  s.updateFails = null;
  await s.OP.reconcileBlock();
  assert.deepEqual(s.updates.map(tab => tab.id), [2, 1]);
});
