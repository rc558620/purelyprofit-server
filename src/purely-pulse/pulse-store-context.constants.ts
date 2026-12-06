/** 用户当前选中的目标门店（值为 storeId） */
export const PULSE_SELECTED_STORE_KEY_PREFIX = 'pulse:selected-store:';

/**
 * 目标门店摘要缓存（值为 PulseTargetStoreSummary）。
 *
 * 门店名称 / 地址 / 联系电话属于低频变更的展示字段，按 storeId 缓存 60s
 * 可让每个 Pulse 接口省掉一次 `store.findUnique`；权限判定仍按请求实时进行，
 * 缓存只承载展示字段，不参与授权决策。
 */
export const PULSE_STORE_SUMMARY_KEY_PREFIX = 'pulse:store-summary:';
