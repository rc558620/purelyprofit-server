import type { MembershipSettingPlanId } from './dto/membership-settings.dto';
import type { DefaultMembershipPlanSetting } from './membership-settings.types';

export const DEFAULT_MEMBERSHIP_PLAN_SETTINGS: Record<
  MembershipSettingPlanId,
  DefaultMembershipPlanSetting
> = {
  monthly: {
    planId: 'monthly',
    planName: '月度会员',
    price: 4200,
    originalPrice: 10800,
    durationMonths: 1,
    validDays: null,
  },
  quarterly: {
    planId: 'quarterly',
    planName: '季度会员',
    price: 10800,
    originalPrice: 29800,
    durationMonths: 3,
    validDays: null,
  },
  yearly: {
    planId: 'yearly',
    planName: '年度会员',
    price: 39800,
    originalPrice: 99800,
    durationMonths: 12,
    // 与商家端套餐默认配置、20260912120000 迁移一致：年度会员有效期按自然年 365 天
    validDays: 365,
  },
  lifetime: {
    planId: 'lifetime',
    planName: 'AGES会员',
    price: 39800,
    originalPrice: null,
    durationMonths: null,
    validDays: 730,
  },
};

export const MEMBERSHIP_SETTING_PLAN_ORDER: MembershipSettingPlanId[] = [
  'monthly',
  'quarterly',
  'yearly',
  'lifetime',
];
