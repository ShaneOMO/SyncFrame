/**
 * 房间生命周期与确定性重建测试：
 * - 相同房间名 + 相同邀请码（含公开房 noInvite）在过期/删除后可确定性重建同一 roomId；
 * - 默认 7 天有效期：无人活动超过 7 天 或 影片列表为空超过 7 天（任一满足即删）；
 * - 持久化兼容：media_empty_since 重启保留，旧库 NULL 回落为 lastActiveAt。
 *
 * 运行：node --import tsx --test tests/p4/room-lifecycle.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_ROOM_TTL_MS, RoomRegistry, deriveRoomId } from "../../apps/server/src/room-auth.ts";
import { Store } from "../../apps/server/src/store.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), "syncframe-lifecycle-"));
}

test("默认房间有效期为 7 天", () => {
  assert.equal(DEFAULT_ROOM_TTL_MS, 7 * DAY_MS);
});

test("确定性 roomId：同名（不区分大小写/NFKC）同邀请码派生同一 RFC 9562 UUIDv8；公开房与密码 'public' 隔离", () => {
  const id1 = deriveRoomId("周末电影夜", "room2026");
  const id2 = deriveRoomId("  周末电影夜 ", "ROOM2026");
  const idCase = deriveRoomId("MovieNight", "abcd");
  const idCase2 = deriveRoomId("movienight", "ABCD");
  const idNfkc = deriveRoomId("ＭｏｖｉｅＮｉｇｈｔ", "abcd");

  assert.match(id1, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(id1, id2);
  assert.equal(idCase, idCase2);
  assert.equal(idCase, idNfkc);

  const pub1 = deriveRoomId("公开房间", null);
  const pub2 = deriveRoomId("公开房间", null);
  const invitePublicWord = deriveRoomId("公开房间", "public");
  assert.equal(pub1, pub2);
  assert.notEqual(pub1, invitePublicWord, "公开房与邀请码字符串 'public' 不应碰撞");
});

test("确定性重建：删除或过期后使用相同房间名和邀请码重建获得相同 roomId 且清空影片与旧令牌", () => {
  let now = 1_700_000_000_000;
  const r = new RoomRegistry({ now: () => now });

  // 1) 自动生成邀请码：删除后用相同房间名 + 该邀请码重建
  const first = r.createRoom("alice", { roomName: "CineRoom" });
  const code = first.room.inviteCode!;
  assert.ok(code);
  const reg = r.registerMedia(first.room.roomId, first.member, "", { name: "旧电影.mp4", size: 123 }, [], {
    provider: "直链",
    directUrl: "https://example.com/old.mp4",
  });
  assert.ok("mediaId" in reg);

  r.disposeRoom(first.room.roomId);
  assert.equal(r.peek(first.room.roomId), undefined);

  const recreated = r.createRoom("alice", { roomName: "cineroom", inviteCode: code.toLowerCase() });
  assert.equal(recreated.room.roomId, first.room.roomId);
  assert.equal(recreated.room.inviteCode, code);
  assert.equal(r.listMedia(recreated.room.roomId)?.length, 0, "重建后影片列表应为空");
  assert.notEqual(recreated.room.hostClientId, first.room.hostClientId);
  assert.equal(r.authenticate(recreated.room.roomId, first.member.token), null, "旧成员令牌不得继续有效");

  // 2) 公开房（noInvite: true）删除后也能重建同一 roomId
  const pub = r.createRoom("alice", { roomName: "OpenHall", noInvite: true });
  r.disposeRoom(pub.room.roomId);
  const pub2 = r.createRoom("bob", { roomName: "openhall", noInvite: true });
  assert.equal(pub2.room.roomId, pub.room.roomId);
  assert.equal(pub2.room.inviteCode, null);

  // 3) 碰撞防护：在世房间改名且轮换邀请码后，另一房间使用旧组合不得覆盖在世房间
  const live = r.createRoom("alice", { roomName: "OldRoom", inviteCode: "OLD1" });
  assert.equal(r.renameRoom(live.room.roomId, live.member, "NewRoom").ok, true);
  assert.equal(r.rotateInvite(live.room.roomId, live.member).ok, true);
  const reusedOldCombo = r.createRoom("bob", { roomName: "OldRoom", inviteCode: "OLD1" });
  assert.notEqual(reusedOldCombo.room.roomId, live.room.roomId);
  assert.equal(r.peek(live.room.roomId)?.roomName, "NewRoom");

  r.close();
});

test("7天有效期（OR 逻辑）：无影片列表即使有人活动也到期；有影片且有人在线永不闲置过期", () => {
  let now = 1_700_000_000_000;
  const r = new RoomRegistry({ now: () => now });

  // 场景 A：空影片列表房间在第 5 天刷新了人员活动，第 7 天依然因无影片到期
  const emptyRoom = r.createRoom("alice", { roomName: "空片单房", inviteCode: "EMPT" });
  now += 5 * DAY_MS;
  r.touchActivity(emptyRoom.room.roomId, { persist: true });
  assert.equal(r.sweepExpiredRooms(() => 1).length, 0, "第 5 天尚未到 7 天无影片上限");

  now += 2 * DAY_MS; // 距离创建满 7 天（虽然距离上次活动仅 2 天且此时在线人数为 1）
  const expA = r.sweepExpiredRooms((id) => (id === emptyRoom.room.roomId ? 1 : 0));
  assert.deepEqual(expA, [{ roomId: emptyRoom.room.roomId, reason: "no-media" }]);
  assert.equal(r.peek(emptyRoom.room.roomId), undefined);

  // 场景 B：有影片列表时，只要一直有人在线（onlineCount > 0），超过 7 天也不过期
  const activeRoom = r.createRoom("alice", { roomName: "长播房", inviteCode: "LONG" });
  const add1 = r.registerMedia(activeRoom.room.roomId, activeRoom.member, "", { name: "正片.mp4", size: 10 }, [], {
    provider: "直链",
    directUrl: "https://example.com/movie.mp4",
  });
  assert.ok("mediaId" in add1);
  assert.equal(r.peek(activeRoom.room.roomId)?.mediaEmptySince, null);

  now += 10 * DAY_MS;
  const activeInfo = r.getRoomExpiry(activeRoom.room.roomId, 2);
  assert.ok(activeInfo);
  assert.equal(activeInfo.active, true);
  assert.equal(r.sweepExpiredRooms(() => 2).length, 0, "有影片且有人在线时不得过期");

  // 此时如果最后一人离开（onlineCount=0 且 touchActivity 刷新 lastActiveAt），再过 7 天后因无人过期
  r.touchActivity(activeRoom.room.roomId, { persist: true });
  now += 6 * DAY_MS;
  assert.equal(r.sweepExpiredRooms(() => 0).length, 0);
  now += 1 * DAY_MS;
  const expB = r.sweepExpiredRooms(() => 0);
  assert.deepEqual(expB, [{ roomId: activeRoom.room.roomId, reason: "inactive" }]);
  assert.equal(r.peek(activeRoom.room.roomId), undefined);

  // 场景 C：添加视频清零 mediaEmptySince，移除最后一个视频后重新开始 7 天无影片倒计时
  const toggleRoom = r.createRoom("alice", { roomName: "删片重计房", inviteCode: "TOGG" });
  now += 6 * DAY_MS;
  const add2 = r.registerMedia(toggleRoom.room.roomId, toggleRoom.member, "", { name: "v1.mp4", size: 10 }, [], {
    provider: "直链",
    directUrl: "https://example.com/v1.mp4",
  });
  assert.ok("mediaId" in add2);
  assert.equal(r.peek(toggleRoom.room.roomId)?.mediaEmptySince, null);

  now += 2 * DAY_MS;
  assert.equal(r.sweepExpiredRooms(() => 0).length, 0, "第 6 天添加视频后第 8 天不应过期");
  assert.equal(r.removeMedia(toggleRoom.room.roomId, add2.mediaId, toggleRoom.member.clientId), true);
  const afterRemove = r.peek(toggleRoom.room.roomId);
  assert.equal(afterRemove?.mediaEmptySince, now, "移除最后一条视频后应从当前时间重新计无影片期限");

  now += 6 * DAY_MS;
  assert.equal(r.sweepExpiredRooms(() => 1).length, 0);
  now += 1 * DAY_MS;
  assert.deepEqual(r.sweepExpiredRooms(() => 1), [{ roomId: toggleRoom.room.roomId, reason: "no-media" }]);

  r.close();
});

test("持久化与旧库兼容：mediaEmptySince 重启保留，旧库 NULL 且无影片回落为 lastActiveAt", () => {
  const dir = tempDir();
  try {
    let now = 1_700_000_000_000;
    const store1 = new Store(dir);
    const r1 = new RoomRegistry({ store: store1, now: () => now });
    const created = r1.createRoom("alice", { roomName: "持久化房", inviteCode: "PERS" });
    now += 3 * DAY_MS;
    r1.touchActivity(created.room.roomId, { persist: true });
    r1.close();
    store1.close();

    // 重启恢复：mediaEmptySince 仍为创建时间，lastActiveAt 为第 3 天
    const store2 = new Store(dir);
    const r2 = new RoomRegistry({ store: store2, now: () => now });
    const loaded = r2.peek(created.room.roomId);
    assert.ok(loaded);
    assert.equal(loaded.mediaEmptySince, 1_700_000_000_000);
    assert.equal(loaded.lastActiveAt, 1_700_000_000_000 + 3 * DAY_MS);
    r2.close();
    store2.close();

    // 模拟旧版数据库记录（media_empty_since 为 NULL 且 media 为空）
    const db = new DatabaseSync(path.join(dir, "syncframe.db"));
    db.prepare("UPDATE rooms SET media_empty_since = NULL WHERE room_id = ?").run(created.room.roomId);
    db.close();

    const store3 = new Store(dir);
    const r3 = new RoomRegistry({ store: store3, now: () => now });
    const legacyLoaded = r3.peek(created.room.roomId);
    assert.ok(legacyLoaded);
    assert.equal(legacyLoaded.mediaEmptySince, legacyLoaded.lastActiveAt, "旧库无影片房间应以 lastActiveAt 作为无影片起始时间");
    r3.close();
    store3.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
