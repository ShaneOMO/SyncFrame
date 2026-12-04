/**
 * sync-protocol 单元测试：时钟偏移、目标计算、漂移纠正、状态定序、消息校验。
 * 运行：node --import tsx --test tests/sync/protocol-unit.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { ClockSync } from "../../packages/sync-protocol/src/clock.ts";
import { SyncClient, type MediaAdapter } from "../../packages/sync-protocol/src/client.ts";
import {
  computeTarget,
  isNewerState,
  planCorrection,
  shouldCorrectNow,
} from "../../packages/sync-protocol/src/follower.ts";
import { parseClientMessage } from "../../packages/sync-protocol/src/validate.ts";
import { VirtualMediaClock } from "../../packages/sync-protocol/src/virtual-clock.ts";
import type { RoomState } from "../../packages/sync-protocol/src/types.ts";
import { RoomManager } from "../../apps/server/src/sync-rooms.ts";

function makeState(over: Partial<RoomState> = {}): RoomState {
  return {
    roomId: "r1",
    revision: 1,
    mediaRevision: 1,
    mediaId: "/media/a.mkv",
    mediaMeta: { name: "a.mkv" },
    paused: false,
    positionMs: 60_000,
    rate: 1,
    serverTimeMs: 1_000_000,
    actorId: "host",
    action: "play",
    ...over,
  };
}

// ── ClockSync ──────────────────────────────────────────────
test("时钟偏移：无延迟网络下 offset 精确等于时钟差", () => {
  let t = 0;
  const clock = new ClockSync({ now: () => t });
  // 服务端时钟比客户端快 +5000ms；RTT=100（t0=0, t1 在服务端时刻 5050, t2=100）
  t = 0;
  clock.addSample(0, 5050, 100);
  const est = clock.estimate();
  assert.equal(est.offsetMs, 5000);
  assert.equal(est.bestRttMs, 100);
});

test("时钟偏移：多样本取 RTT 最小者，坏样本被丢弃", () => {
  let t = 0;
  const clock = new ClockSync({ now: () => t, windowSize: 4 });
  // 真实偏移 +200；第一个样本 RTT 大（排队），后续样本 RTT 小
  clock.addSample(0, 200 + 400, 800); // rtt=800, offset=200+400-400=200？ 对称假设下 offset=200
  t = 1000;
  clock.addSample(1000, 1000 + 200 + 50, 1100); // rtt=100, offset=200
  t = 2000;
  clock.addSample(2000, 2000 + 200 + 30, 2060); // rtt=60, offset=200
  const est = clock.estimate();
  assert.ok(Math.abs(est.offsetMs - 200) <= 60, `offset=${est.offsetMs}`);
  assert.equal(est.bestRttMs, 60);
});

test("时钟偏移：单次跳变受 maxStepMs 限制", () => {
  let t = 0;
  const clock = new ClockSync({ now: () => t, maxStepMs: 250 });
  clock.addSample(0, 500, 100); // offset=500 被采纳（首个样本）
  t = 1000;
  // 来一个噪声样本声称 offset=5000，rtt 很小
  clock.addSample(1000, 5000 + 1050, 1100);
  const est = clock.estimate();
  assert.ok(est.offsetMs <= 500 + 250, `offset=${est.offsetMs} 不应跳到 5000`);
});

test("时钟偏移：负 RTT / 超 RTT 上限样本返回 null", () => {
  const clock = new ClockSync({ maxRttMs: 500 });
  assert.equal(clock.addSample(100, 150, 90), null); // t2<t0
  assert.equal(clock.addSample(0, 100, 2000), null); // rtt=2000 > 500
});

// ── computeTarget / planCorrection ─────────────────────────
test("目标位置：播放中按经过时间×倍速推进", () => {
  const s = makeState({ paused: false, positionMs: 60_000, rate: 2, serverTimeMs: 1000 });
  const { targetMs } = computeTarget(s, 1000 + 5000); // 服务端过了 5s
  assert.equal(targetMs, 60_000 + 10_000);
});

test("目标位置：暂停时不推进", () => {
  const s = makeState({ paused: true, positionMs: 60_000, serverTimeMs: 1000 });
  const { targetMs } = computeTarget(s, 1000 + 5000);
  assert.equal(targetMs, 60_000);
});

test("漂移纠正：阈值内不 seek，阈值外硬 seek", () => {
  const s = makeState({ serverTimeMs: 1000 });
  const within = planCorrection(s, 1000 + 300, 60_000 + 300 + 900); // 漂移 +900ms
  assert.equal(within.kind, "none");
  const beyond = planCorrection(s, 1000 + 300, 60_000 + 300 + 1200); // 漂移 +1200ms
  assert.equal(beyond.kind, "seek");
  assert.equal(beyond.targetMs, 60_000 + 300);
});

test("漂移纠正：force（加入/重连/命令）即使在阈值内也 seek 对齐", () => {
  const s = makeState({ action: "seek", paused: false, positionMs: 30_000, serverTimeMs: 500 });
  const plan = planCorrection(s, 500 + 100, 30_000 + 80, { force: true });
  assert.equal(plan.kind, "seek");
  assert.ok(Math.abs(plan.driftMs) <= 1000, "阈值内 force 不触发大幅跳转");
});

// ── 周期纠偏闸门（暂停 / 缓冲 / 冷却）─────────────────────
test("纠偏闸门：暂停时不纠偏", () => {
  assert.equal(shouldCorrectNow({ paused: true, buffering: false, nowMs: 10_000, lastSeekAtMs: 0, cooldownMs: 5000 }), false);
});

test("纠偏闸门：缓冲时不纠偏（避免 seek→缓冲作废→更卡的死循环）", () => {
  assert.equal(shouldCorrectNow({ paused: false, buffering: true, nowMs: 10_000, lastSeekAtMs: 0, cooldownMs: 5000 }), false);
});

test("纠偏闸门：冷却期内不纠偏，冷却结束后恢复", () => {
  const base = { paused: false, buffering: false, lastSeekAtMs: 10_000, cooldownMs: 5000 };
  assert.equal(shouldCorrectNow({ ...base, nowMs: 13_000 }), false, "冷却中");
  assert.equal(shouldCorrectNow({ ...base, nowMs: 15_000 }), true, "冷却结束");
  assert.equal(shouldCorrectNow({ ...base, nowMs: 20_000 }), true, "冷却结束更久");
});

test("纠偏闸门：本会话从未硬 seek 过时立即可纠偏", () => {
  assert.equal(shouldCorrectNow({ paused: false, buffering: false, nowMs: 1_000, lastSeekAtMs: 0, cooldownMs: 5000 }), true);
  assert.equal(shouldCorrectNow({ paused: false, buffering: false, nowMs: Date.now(), lastSeekAtMs: 0, cooldownMs: 5000 }), true);
});

// ── isNewerState ───────────────────────────────────────────
test("状态定序：revision 乱序丢弃，mediaRevision 优先", () => {
  const cur = { revision: 10, mediaRevision: 2 };
  assert.equal(isNewerState({ revision: 9, mediaRevision: 2 }, cur), false); // S14 旧消息
  assert.equal(isNewerState({ revision: 11, mediaRevision: 2 }, cur), true);
  assert.equal(isNewerState({ revision: 1, mediaRevision: 3 }, cur), true); // 换片后一切新状态胜出
  assert.equal(isNewerState({ revision: 99, mediaRevision: 1 }, cur), false); // 旧片迟到消息
  assert.equal(isNewerState({ revision: 1, mediaRevision: 1 }, null), true); // 首个状态
});

// ── parseClientMessage ─────────────────────────────────────
test("消息校验：合法命令通过", () => {
  const cases = [
    { t: "cmd", action: "play", positionMs: 1000 },
    { t: "cmd", action: "pause", positionMs: 1000 },
    { t: "cmd", action: "seek", positionMs: 5000 },
    { t: "cmd", action: "rate", rate: 1.25, positionMs: 1000 },
    { t: "cmd", action: "load", mediaId: "/movies/a.mkv", mediaMeta: { name: "a.mkv" }, positionMs: 0, paused: true, rate: 1 },
    { t: "hb", positionMs: 100, paused: false, rate: 1 },
    { t: "ping", id: "abc" },
    { t: "bye" },
  ];
  for (const c of cases) {
    const r = parseClientMessage(JSON.stringify(c));
    assert.ok(r.ok, `${c.t}/${(c as { action?: string }).action ?? ""} 应通过: ${r.ok ? "" : r.reason}`);
  }
});

test("消息校验：非法形状与 URL 泄露被拒（S13/S14 服务端防线）", () => {
  const bad = [
    { t: "cmd", action: "seek", positionMs: NaN },
    { t: "cmd", action: "seek", positionMs: -5 },
    { t: "cmd", action: "rate", rate: 40, positionMs: 0 },
    { t: "cmd", action: "rate", rate: 1.3, positionMs: 0 }, // 不在白名单
    { t: "cmd", action: "load", mediaId: "http://cdn.example.com/x.mkv?sign=s", positionMs: 0, paused: true, rate: 1 },
    { t: "cmd", action: "load", mediaId: "/ok.mkv", mediaMeta: { nope: 1 }, positionMs: 0, paused: true, rate: 1 },
    { t: "hb", positionMs: Number.POSITIVE_INFINITY, paused: false, rate: 1 },
    { t: "cmd", action: "evict", positionMs: 0 },
    { t: "mystery" },
    "not json",
  ];
  for (const c of bad) {
    const raw = typeof c === "string" ? c : JSON.stringify(c);
    const r = parseClientMessage(raw);
    assert.ok(!r.ok, `${raw.slice(0, 60)} 应被拒绝`);
  }
});

// ── VirtualMediaClock ──────────────────────────────────────
test("虚拟时钟：seek 延迟期内保持原位，完成后落到目标并补记墙钟推进", () => {
  let t = 0;
  const vc = new VirtualMediaClock({ seekLatencyMs: 200, now: () => t });
  vc.setPosition(10_000);
  vc.play();
  t = 1000;
  assert.ok(Math.abs(vc.getCurrentTimeMs() - 11_000) < 1);
  vc.seek(60_000);
  t = 1100;
  assert.ok(vc.getCurrentTimeMs() < 11_100, "seek 中不应前进到目标");
  t = 1300;
  // 落点 = 目标 + seek 发起以来的墙钟推进（播放中 300ms × 1）
  assert.equal(vc.getCurrentTimeMs(), 60_300);
  t = 1500;
  assert.equal(vc.getCurrentTimeMs(), 60_500);
});

test("虚拟时钟：倍速与暂停", () => {
  let t = 0;
  const vc = new VirtualMediaClock({ now: () => t });
  vc.setPosition(0);
  vc.play();
  vc.setRate(2);
  t = 5000;
  assert.equal(vc.getCurrentTimeMs(), 10_000);
  vc.pause();
  t = 9000;
  assert.equal(vc.getCurrentTimeMs(), 10_000);
});

// ── SyncClient 观众手势补播 & 重连定时器清理 ──────────────
class FakeWS {
  static instances: FakeWS[] = [];
  readyState = 1;
  sent: string[] = [];
  private listeners = new Map<string, ((ev: unknown) => void)[]>();
  constructor(_url: string, _protocols?: string | string[]) {
    FakeWS.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    this.emit("close", { code, reason });
  }
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  emit(type: string, ev: unknown = {}): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
}

test("SyncClient 观众 resumeFromGesture 不发 cmd 且先 seek 到目标位置", async () => {
  FakeWS.instances = [];
  let now = 1000;
  let blockPlay = true;
  let gestureCalls = 0;
  const vc = new VirtualMediaClock({ now: () => now });
  const adapter: MediaAdapter = {
    getTimeMs: () => vc.getCurrentTimeMs(),
    isPaused: () => vc.isPaused(),
    getRate: () => vc.getRate(),
    play: async () => {
      if (blockPlay) throw new Error("NotAllowedError");
      vc.play();
    },
    pause: () => vc.pause(),
    seek: (ms) => vc.seek(ms),
    setRate: (r) => vc.setRate(r),
  };
  const noopTimers = {
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  const client = new SyncClient({
    wsUrl: "ws://localhost/ws?room=r1",
    role: "viewer",
    media: adapter,
    now: () => now,
    timers: noopTimers,
    WebSocketImpl: FakeWS,
    onGestureNeeded: () => {
      gestureCalls++;
    },
  });
  client.connect();
  const sock = FakeWS.instances[0];
  sock.emit("open");
  sock.sent = [];

  // 房主在 t=1000 时于 30_000ms 开播，观众自动播放被拦
  client.ingestServerMessage({
    t: "state",
    roomId: "r1",
    revision: 1,
    mediaRevision: 1,
    mediaId: "m_1",
    mediaMeta: { name: "a.mkv" },
    paused: false,
    positionMs: 30_000,
    rate: 1.5,
    serverTimeMs: 1000,
    actorId: "host",
    action: "play",
  });
  await Promise.resolve();
  assert.equal(gestureCalls, 1, "自动播放被拦应触发 onGestureNeeded");
  assert.equal(vc.isPaused(), true);

  // 4 秒后用户点击「加入播放」：目标位置 = 30_000 + 4000 * 1.5 = 36_000
  now = 5000;
  blockPlay = false;
  await client.resumeFromGesture();
  assert.equal(vc.isPaused(), false);
  assert.equal(vc.getRate(), 1.5);
  assert.equal(vc.getCurrentTimeMs(), 36_000);
  const sentCmds = sock.sent.map((s) => JSON.parse(s) as { t: string }).filter((m) => m.t === "cmd");
  assert.equal(sentCmds.length, 0, "观众点击加入播放绝不向服务端发送 cmd");
});

test("SyncClient disconnect 取消待执行的重连定时器", () => {
  FakeWS.instances = [];
  let nextHandle = 1;
  const timeouts = new Map<number, () => void>();
  const timers = {
    setInterval: () => nextHandle++,
    clearInterval: () => {},
    setTimeout: (fn: () => void) => {
      const id = nextHandle++;
      timeouts.set(id, fn);
      return id;
    },
    clearTimeout: (h: unknown) => {
      timeouts.delete(h as number);
    },
  };
  const vc = new VirtualMediaClock({});
  const client = new SyncClient({
    wsUrl: "ws://localhost/ws?room=r1",
    role: "viewer",
    media: {
      getTimeMs: () => vc.getCurrentTimeMs(),
      isPaused: () => vc.isPaused(),
      getRate: () => vc.getRate(),
      play: () => vc.play(),
      pause: () => vc.pause(),
      seek: (ms) => vc.seek(ms),
      setRate: (r) => vc.setRate(r),
    },
    timers,
    WebSocketImpl: FakeWS,
  });
  client.connect();
  const sock = FakeWS.instances[0];
  sock.emit("close", { code: 1006, reason: "drop" });
  assert.equal(timeouts.size, 1, "断线应安排重连定时器");
  client.disconnect();
  assert.equal(timeouts.size, 0, "disconnect 应清理重连定时器");
  assert.equal(FakeWS.instances.length, 1);
});

// ── RoomManager.stamp 严格单调性 ───────────────────────────
test("RoomManager.stamp 同毫秒与时钟回拨下仍严格递增", () => {
  let now = 1000;
  const rm = new RoomManager({ now: () => now });
  assert.equal(rm.stamp(), 1000);
  assert.equal(rm.stamp(), 1001);
  assert.equal(rm.stamp(), 1002);
  now = 800; // 系统时钟回拨
  assert.equal(rm.stamp(), 1003);
  now = 2000;
  assert.equal(rm.stamp(), 2000);
});
