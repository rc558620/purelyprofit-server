/**
 * 单个 Socket.IO 连接的「房间 → storeId 引用计数」追踪器。
 * 按房间维度去重，避免同一 socket 重复订阅同一房间时累加超出实际房籍的分片引用；
 * 退房（unsubscribe.room）与断连时精确成对释放门店分片引用。
 */
export class SocketRoomStoreTracker {
  private readonly refsBySocket = new Map<
    string,
    Map<string, { storeId: number; count: number }>
  >();

  has(socketId: string, room: string): boolean {
    return this.refsBySocket.get(socketId)?.has(room) ?? false;
  }

  /** 登记一次入房引用，返回是否为该 socket+room 的首次引用（true 时才需新增分片订阅） */
  add(socketId: string, room: string, storeId: number): boolean {
    const rooms =
      this.refsBySocket.get(socketId) ??
      new Map<string, { storeId: number; count: number }>();
    const existing = rooms.get(room);
    if (existing) {
      existing.count += 1;
      return false;
    }
    rooms.set(room, { storeId, count: 1 });
    this.refsBySocket.set(socketId, rooms);
    return true;
  }

  /** 释放一次引用；仅当该 socket+room 引用归零时返回需释放的 storeId，否则返回 undefined */
  remove(socketId: string, room: string): number | undefined {
    const rooms = this.refsBySocket.get(socketId);
    const existing = rooms?.get(room);
    if (!rooms || !existing) return undefined;
    if (existing.count > 1) {
      existing.count -= 1;
      return undefined;
    }
    rooms.delete(room);
    if (rooms.size === 0) this.refsBySocket.delete(socketId);
    return existing.storeId;
  }

  /** 断连清理：展开返回该 socket 所有应释放的分片门店引用（每个房间引用各一次） */
  removeAll(socketId: string): number[] {
    const rooms = this.refsBySocket.get(socketId);
    this.refsBySocket.delete(socketId);
    if (!rooms) return [];
    const storeIds: number[] = [];
    for (const { storeId, count } of rooms.values()) {
      for (let index = 0; index < count; index += 1) storeIds.push(storeId);
    }
    return storeIds;
  }

  clear(): void {
    this.refsBySocket.clear();
  }
}
