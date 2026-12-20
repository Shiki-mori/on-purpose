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
  s.leave = id => { s.tabs[id] = "https://example.com/"; return OP.handleTabLeft(id); };
  s.restore = (id, url, purposeOpen) => {
    s.tabs[id] = url;
    return OP.handleContentReady({ url, restored: true, purposeOpen }, { tab: { id } });
  };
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

test("目的询问没答就跳到站外，其他标签页从零开始计时", async () => {
  const s = setup([1]);
  s.session.interrupt = { active: false, reason: null, pending: {} };
  await s.load(2, HOME);
  assert.deepEqual(Object.keys(s.session.purposePending), ["2"]);
  assert.equal(s.due(), undefined);
  s.now += MINUTE;
  await s.leave(2);
  assert.deepEqual(s.session.purposePending, {});
  assert.equal(s.session.timer.intervalKind, "first");
  assert.equal(s.due(), s.now + 3 * MINUTE);
  assert.equal(s.local.records.length, 0);
});

test("唯一的标签页跳到站外即清会话，再打开视频页会重新询问", async () => {
  const s = setup([]);
  s.session = plain(s.OP.createEmptySessionState());
  assert.equal((await s.load(1)).showPurpose, true);
  await s.leave(1);
  assert.deepEqual(s.session, plain(s.OP.createEmptySessionState()));
  assert.equal((await s.load(2)).showPurpose, true);
  await s.OP.handlePurposeContinue({}, { tab: { id: 2 } });
  assert.ok(s.due());
});

test("计时中全部跳到站外，计时清零", async () => {
  const s = setup([1]);
  await s.answer(1);
  assert.ok(s.due());
  await s.leave(1);
  assert.equal(s.due(), undefined);
  assert.equal(s.session.roundActive, false);
});

test("打断没答就跳到站外：还有待答页则等待，没有则计时", async () => {
  const s = setup([1, 2]);
  s.tabs[3] = VIDEO;
  await s.leave(1);
  assert.deepEqual(s.pending(), ["2"]);
  assert.equal(s.due(), undefined);
  await s.leave(2);
  assert.equal(s.session.timer.intervalKind, "again");
  assert.ok(s.due());
});

test("无关标签页在站外跳转不影响会话和计时", async () => {
  const s = setup([1]);
  await s.answer(1);
  const before = plain(s.session);
  const due = s.due();
  s.now += MINUTE;
  await s.leave(9);
  assert.deepEqual(s.session, before);
  assert.equal(s.due(), due);
});

test("处理跳走事件时已经回到站内，保留未完成的询问", async () => {
  const s = setup([1]);
  await s.load(1, HOME);
  await s.OP.handleTabLeft(1);
  assert.deepEqual(Object.keys(s.session.purposePending), ["1"]);
});

test("往返缓存恢复：未答主页继续问并可回答，已答主页不再问", async () => {
  const s = setup([1]);
  s.session.interrupt = { active: false, reason: null, pending: {} };
  await s.load(2, HOME);
  await s.leave(2);
  assert.equal((await s.restore(2, HOME, true)).showPurpose, true);
  assert.equal(s.session.timer.mode, "idle");
  assert.equal((await s.OP.handlePurposeContinue({}, { tab: { id: 2 } })).ok, true);
  const due = s.due();
  assert.ok(due);
  const again = await s.restore(2, HOME, false);
  assert.equal(again.showPurpose || again.showInterrupt, false);
  assert.equal(s.due(), due);
});

test("往返缓存恢复：会话已清空时重新询问", async () => {
  const s = setup([1]);
  await s.leave(1);
  const ready = await s.restore(1, VIDEO, false);
  assert.equal(ready.showPurpose, true);
  assert.equal(ready.showInterrupt, false);
});

test("往返缓存恢复：不再待答的打断不显示", async () => {
  const s = setup([1, 2]);
  await s.leave(2);
  await s.answer(1);
  assert.equal((await s.restore(2, VIDEO, false)).showInterrupt, false);
});

function snoozed(tabIds, minutes = 10) {
  const s = setup(tabIds);
  s.session.interrupt = { active: false, reason: null, pending: {} };
  s.local.snooze.until = s.now + minutes * MINUTE;
  s.alarms[s.OP.ALARM_SNOOZE] = { when: s.local.snooze.until };
  s.interrupts = () => s.session.interrupt.active;
  s.fireSnooze = () => s.OP.handleSnoozeAlarm({ name: s.OP.ALARM_SNOOZE });
  return s;
}

test("暂停到期后线程先被别的事件唤醒，仍弹出打断，随后的闹钟不重复处理", async () => {
  const s = snoozed([1, 2]);
  s.now += 10 * MINUTE + 500;
  await s.OP.reconcileSnooze();
  assert.equal(s.local.snooze.until, null);
  assert.equal(s.session.interrupt.reason, "snooze");
  assert.deepEqual(s.pending(), ["1", "2"]);
  await s.answer(1);
  const session = plain(s.session);
  const due = s.due();
  s.sent.length = 0;
  await s.fireSnooze();
  assert.deepEqual(s.session, session);
  assert.equal(s.due(), due);
  assert.deepEqual(s.sent, []);
  assert.equal(s.alarms[s.OP.ALARM_SNOOZE], undefined);
});

test("暂停到期时线程一直运行，由闹钟弹出打断", async () => {
  const s = snoozed([1]);
  s.now += 10 * MINUTE;
  await s.fireSnooze();
  assert.equal(s.interrupts(), true);
  assert.equal(s.local.snooze.until, null);
});

test("浏览器重启后发现暂停已过期，不补弹，残留闹钟也不弹", async () => {
  const s = snoozed([1]);
  s.session = null;
  s.now += 60 * MINUTE;
  await s.OP.reconcileSnooze();
  assert.equal(s.local.snooze.until, null);
  assert.equal(s.session, null);
  await s.fireSnooze();
  assert.equal(s.session, null);
  const ready = await s.load(1);
  assert.equal(ready.showPurpose, true);
  assert.equal(ready.showInterrupt, false);
});

test("到期时已没有 B 站标签页，不弹打断", async () => {
  const s = snoozed([]);
  s.now += 10 * MINUTE;
  await s.OP.reconcileSnooze();
  assert.equal(s.local.snooze.until, null);
  assert.equal(s.interrupts(), false);
});

test("暂停未到期：线程唤醒或闹钟略早只重设闹钟，不弹打断", async () => {
  const s = snoozed([1]);
  const until = s.local.snooze.until;
  s.alarms = {};
  s.now += MINUTE;
  await s.OP.reconcileSnooze();
  assert.equal(s.alarms[s.OP.ALARM_SNOOZE].when, until);
  s.alarms = {};
  await s.fireSnooze();
  assert.equal(s.alarms[s.OP.ALARM_SNOOZE].when, until);
  assert.equal(s.local.snooze.until, until);
  assert.equal(s.interrupts(), false);
});

test("定时禁用时段内到期，只清截止时间，不弹打断", async () => {
  const s = snoozed([1]);
  s.now = Date.UTC(2026, 11, 20, 17);
  s.local.snooze.until = s.now - 1;
  await s.OP.reconcileSnooze();
  assert.equal(s.local.snooze.until, null);
  assert.equal(s.interrupts(), false);
});

test("打断未答完时开始暂停：本轮结束，截止前刷新和新标签页都不弹，到期重新弹出", async () => {
  const s = setup([1, 2]);
  await s.load(3, HOME);
  assert.equal((await s.OP.handleSnoozeSet({ minutes: "10" })).ok, true);
  assert.equal(s.session.interrupt.active, false);
  assert.deepEqual(s.pending(), []);
  assert.deepEqual(Object.keys(s.session.purposePending), ["3"]);
  assert.equal(s.local.records.length, 0);
  assert.equal(s.due(), undefined);
  for (const id of [1, 2, 4]) {
    assert.equal((await s.load(id)).showInterrupt, false);
  }
  assert.equal((await s.load(3, HOME)).showInterrupt, false);
  assert.equal((await s.answer(1)).ok, false);
  s.now += 10 * MINUTE;
  await s.OP.handleSnoozeAlarm({ name: s.OP.ALARM_SNOOZE });
  assert.equal(s.session.interrupt.reason, "snooze");
  assert.deepEqual(s.pending(), ["1", "2", "3", "4"]);
});

test("已有标签页回答、计时走动时开始暂停，未答页也不再弹", async () => {
  const s = setup([1, 2]);
  await s.answer(1);
  assert.ok(s.due());
  await s.OP.handleSnoozeSet({ minutes: "10" });
  assert.equal(s.due(), undefined);
  assert.equal(s.session.timer.mode, "idle");
  assert.equal((await s.load(2)).showInterrupt, false);
});

test("重置：结束暂停，两个间隔恢复默认，从零按首次间隔计时，残留闹钟不弹", async () => {
  const s = snoozed([1, 2]);
  s.local.settings.firstIntervalMinutes = 20;
  s.local.settings.againIntervalMinutes = 30;
  s.local.snoozeButton = { xRatio: 0.5, yRatio: 0.5 };
  s.now += MINUTE;
  const reply = await s.OP.handleSnoozeReset();
  assert.deepEqual(plain(reply), { ok: true, snooze: { until: null, xRatio: 0.5, yRatio: 0.5 } });
  assert.equal(s.local.snooze.until, null);
  assert.equal(s.local.settings.firstIntervalMinutes, 3);
  assert.equal(s.local.settings.againIntervalMinutes, 3);
  assert.equal(s.alarms[s.OP.ALARM_SNOOZE], undefined);
  assert.equal(s.session.timer.intervalKind, "first");
  assert.equal(s.due(), s.now + 3 * MINUTE);
  assert.deepEqual(s.sent, [1, 2]);
  await s.fireSnooze();
  assert.equal(s.interrupts(), false);
});

test("没有暂停时重置：计时从零重新开始，不立即弹出", async () => {
  const s = setup([1, 2]);
  s.local.settings.againIntervalMinutes = 30;
  await s.answer(1);
  s.now += 10 * MINUTE;
  assert.equal((await s.OP.handleSnoozeReset()).ok, true);
  assert.equal(s.session.interrupt.active, false);
  assert.equal(s.due(), s.now + 3 * MINUTE);
  assert.deepEqual(s.pending(), ["2"]);
});

test("重置时目的询问未完成：不计时，完成后按默认首次间隔计时", async () => {
  const s = snoozed([1]);
  s.local.settings.firstIntervalMinutes = 20;
  await s.load(2, HOME);
  assert.equal((await s.OP.handleSnoozeReset()).ok, true);
  assert.equal(s.due(), undefined);
  await s.OP.handlePurposeContinue({}, { tab: { id: 2 } });
  assert.equal(s.due(), s.now + 3 * MINUTE);
});

test("打断还没有人回答时重置：本轮打断保留，不开始计时", async () => {
  const s = setup([1, 2]);
  assert.equal((await s.OP.handleSnoozeReset()).ok, true);
  assert.equal(s.session.interrupt.active, true);
  assert.deepEqual(s.pending(), ["1", "2"]);
  assert.equal(s.due(), undefined);
});

test("重置保存失败时返回失败，暂停和间隔不变", async () => {
  const s = snoozed([1]);
  s.local.settings.firstIntervalMinutes = 20;
  const before = plain(s.local);
  s.OP.writeLocal = async () => { throw new Error("write"); };
  assert.equal((await s.OP.handleSnoozeReset()).ok, false);
  assert.deepEqual(s.local, before);
  assert.ok(s.alarms[s.OP.ALARM_SNOOZE]);
});
