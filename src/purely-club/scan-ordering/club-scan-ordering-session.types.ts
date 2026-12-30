// 扫码点餐桌台会话服务内部类型：桌台快照、会话记录与建会话入站上下文

/** 会话响应里的桌台快照；区域 / 桌型按查询口径可选。 */
export interface SessionTableSnapshot {
  id: number;
  tableCode: string;
  name: string;
  capacity: number;
  status: string;
  area?: { name: string } | null;
  type?: { name: string } | null;
}

/** 会话响应映射所需的最小记录字段 */
export interface SessionRecord {
  id: number;
  guestCount: number;
  status: string;
  expiresAt: Date;
}

/** 事务内创建新会话所需的参数。 */
export interface SessionCreateInput {
  storeId: number;
  tableId: number;
  clubUserId: number;
  guestCount: number | undefined;
  expiresAt: Date;
  now: Date;
}
