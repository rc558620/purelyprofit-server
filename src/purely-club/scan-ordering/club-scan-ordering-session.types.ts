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

/** 建会话所需的门店/桌台上下文；qrToken 直传分支顺带给出前端同步业态所需的门店标记 */
export interface SessionEntryContext {
  storeId: number;
  table: SessionTableSnapshot;
  storeFlags?: {
    id: number;
    businessMode: string;
    memberCareEnabled: boolean;
  };
}
