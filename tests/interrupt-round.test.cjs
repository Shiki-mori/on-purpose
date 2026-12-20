const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { randomUUID } = require("node:crypto");
const { test } = require("node:test");

const plain = value => JSON.parse(JSON.stringify(value));
const VIDEO = "https://www.bilibili.com/video/BV1";
const HOME = "https://www.bilibili.com/";
const MINUTE = 60000;

// 北京时间 2026-12-20 12:00，避开定时禁用时段。
function setup(tabIds = [1, 2]) {
  const s = { now: Date.UTC(2026, 11, 20, 4), alarms: {}, sent: [], session: null };
  s.tabs = Object.fromEntries(tabIds.map(id => [id, VIDEO]));
  const context = vm.createContext({
    URL,
    crypto: { randomUUID },
    chrome: {
      runtime: { onMessage: { addListener() {} }, lastError: null },
      tabs: {
        remove(id, callback) { delete s.tabs[id]; callback(); },
        query(query, callback) {
          if (s.queryFails) context.chrome.runtime.lastError = { message: "query failed" };
          callback(Object.entries(s.tabs).map(([id, url]) => ({ id: Number(id), url })));
          context.chrome.runtime.lastError = null;
        },
        sendMessage(id, message, callback) { s.sent.push(id); callback(); }
      },
      alarms: {
        create(name, options, callback) { s.alarms[name] = options; callback(); },
        clear(name, callback) { delete s.alarms[name]; callback(); }
      }
    }
  });
  context.now = () => s.now;
  vm.runInContext("Date.now = now", context);
  for (const file of ["shared/constants.js", "shared/time.js", "shared/storage.js", "sites/bilibili.js", "sites/index.js", "background/runtime.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "../extension/src", file), "utf8"), context);
  }
  const { OP } = context;
  s.OP = OP;
  s.local = plain(OP.createInitialLocalState());
  s.session = plain(OP.createEmptySessionState());
  s.session.roundActive = true;
  s.session.purposeAnswered = true;
  s.session.interrupt = { active: true, reason: "timer", pending: Object.fromEntries(tabIds.map(id => [id, true])) };
  OP.ensureLocalState = async () => plain(s.local);
  OP.readSession = async () => plain(s.session);
  OP.writeLocal = async local => { s.local = plain(local); };
  OP.writeSession = async session => { s.session = plain(session); };
  s.load = (id, url = VIDEO) => {
    s.tabs[id] = url;
    return OP.handleContentReady({ url }, { tab: { id } });
  };
  s.answer = id => OP.handleInterruptContinue({}, { tab: { id } });
  s.close = id => { delete s.tabs[id]; return OP.handleTabRemoved(id); };
  s.due = () => s.alarms[OP.ALARM_TIMER] && s.alarms[OP.ALARM_TIMER].when;
  s.pending = () => Object.keys(s.session.interrupt.pending);
  return s;
}

test("第一次回答即开始计时，其他标签页之后回答不重设计时", async () => {
  const s = setup();
  assert.equal((await s.answer(1)).ok, true);
  const due = s.now + 3 * MINUTE;
  assert.equal(s.due(), due);
  assert.equal(s.session.interrupt.active, false);
  assert.deepEqual(s.pending(), ["2"]);
  s.now += MINUTE;
  assert.equal((await s.answer(2)).ok, true);
  assert.equal(s.due(), due);
  assert.equal(s.session.timer.startedAt, due - 3 * MINUTE);
  assert.equal(s.local.records.length, 2);
  assert.equal((await s.answer(2)).ok, false);
});

test("回答后：已答页刷新和新标签页不弹，未答页刷新仍弹", async () => {
  const s = setup();
  await s.answer(1);
  assert.equal((await s.load(1)).showInterrupt, false);
  assert.equal((await s.load(3)).showInterrupt, false);
  assert.equal((await s.load(2)).showInterrupt, true);
  assert.deepEqual(s.pending(), ["2"]);
});

test("还没有标签页回答时，新标签页也弹并需要回答", async () => {
  const s = setup();
  assert.equal((await s.load(3)).showInterrupt, true);
  assert.deepEqual(s.pending(), ["1", "2", "3"]);
  assert.equal(s.session.timer.mode, "idle");
});

test("有标签页一直不答，下一轮仍到时弹出，未答页只需回答一次", async () => {
  const s = setup();
  await s.answer(1);
  s.now += 3 * MINUTE;
  await s.OP.handleTimerAlarm({ name: s.OP.ALARM_TIMER });
  assert.deepEqual(s.sent, [1, 2]);
  assert.equal(s.session.interrupt.active, true);
  assert.deepEqual(s.pending(), ["1", "2"]);
  await s.answer(2);
  assert.deepEqual(s.pending(), ["1"]);
  assert.equal(s.due(), s.now + 3 * MINUTE);
});

test("未答的标签页跳到站外或没有内容脚本，不影响其他页回答后计时", async () => {
  const s = setup();
  s.tabs[2] = "https://example.com/";
  await s.answer(1);
  assert.equal(s.session.timer.intervalKind, "again");
  assert.ok(s.due());
});

test("关闭标签页不算回答：还有待答页时不计时，全部关掉后才计时", async () => {
  const s = setup([1, 2]);
  s.tabs[3] = VIDEO;
  await s.OP.handleInterruptCloseTab({}, { tab: { id: 1 } });
  await s.OP.handleTabRemoved(1);
  assert.equal(s.session.timer.mode, "idle");
  assert.equal(s.session.interrupt.active, true);
  await s.close(2);
  assert.equal(s.session.timer.intervalKind, "again");
  assert.ok(s.due());
});

test("已有回答后关闭未答页，不重设计时", async () => {
  const s = setup();
  await s.answer(1);
  const due = s.due();
  s.now += MINUTE;
  await s.close(2);
  assert.equal(s.due(), due);
  assert.deepEqual(s.pending(), []);
});

test("回答时还有目的询问未完成，等目的询问完成后用首次间隔", async () => {
  const s = setup();
  const ready = await s.load(3, HOME);
  assert.equal(ready.showPurpose && ready.showInterrupt, true);
  await s.answer(1);
  assert.equal(s.session.timer.mode, "idle");
  s.now += MINUTE;
  await s.OP.handlePurposeContinue({}, { tab: { id: 3 } });
  assert.equal(s.session.timer.intervalKind, "first");
  assert.equal(s.due(), s.now + 3 * MINUTE);
  assert.deepEqual(s.pending(), ["2", "3"]);
  assert.equal((await s.answer(3)).ok, true);
});

test("目的询问完成但打断还没有人回答时，不开始计时", async () => {
  const s = setup();
  await s.load(3, HOME);
  await s.OP.handlePurposeContinue({}, { tab: { id: 3 } });
  assert.equal(s.session.timer.mode, "idle");
  assert.equal(s.session.interrupt.active, true);
});

test("暂停期间回答不启动计时，之后打开的标签页不再弹", async () => {
  const s = setup();
  s.local.snooze.until = s.now + 10 * MINUTE;
  await s.answer(1);
  assert.equal(s.session.timer.mode, "idle");
  assert.equal(s.due(), undefined);
  assert.equal((await s.load(3)).showInterrupt, false);
});

test("回答时查询标签页失败则回滚记录，可重试", async () => {
  const s = setup();
  s.queryFails = true;
  assert.equal((await s.answer(1)).ok, false);
  assert.equal(s.local.records.length, 0);
  assert.deepEqual(s.pending(), ["1", "2"]);
  s.queryFails = false;
  assert.equal((await s.answer(1)).ok, true);
  assert.equal(s.local.records.length, 1);
});
