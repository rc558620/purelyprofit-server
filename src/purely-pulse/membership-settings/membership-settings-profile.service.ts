import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type {
  MembershipPlanSettingItemDto,
  MembershipSettingPlanId,
} from './dto/membership-settings.dto';
import {
  DEFAULT_MEMBERSHIP_PLAN_SETTINGS,
  MEMBERSHIP_SETTING_PLAN_ORDER,
} from './membership-settings.constants';
import { LIFETIME_PLAN_DISPLAY_NAME } from '../../purely-profit/member/platform-membership/platform-membership.constants';
import {
  applyMembershipPlanDurations,
  ensureMembershipPlanDurationsFresh,
} from '../../purely-profit/member/platform-membership/membership-expiry.utils';
import { invalidatePlanCatalogCache } from '../../purely-profit/member/platform-membership/platform-membership.query';
import {
  listMembershipPlanSettingRecords,
  upsertMembershipPlanSettingRecord,
} from './membership-settings.query';
import type {
  MembershipPlanSettingPatch,
  MembershipPlanSettingRecord,
} from './membership-settings.types';

@Injectable()
export class PulseMembershipSettingsProfileService {
  constructor(private readonly prisma: PrismaService) {}

  async loadSettings(): Promise<MembershipPlanSettingRecord[]> {
    const existingSettings = await listMembershipPlanSettingRecords(
      this.prisma,
    );

    const existingByPlanId = new Map<
      MembershipSettingPlanId,
      MembershipPlanSettingRecord
    >(existingSettings.map((setting) => [setting.planId, setting]));

    // 检查每个期望的 planId 是否都存在，而非仅判断数量
    // （避免 DB 有 4 条记录但 planId 不覆盖全部的情况）
    const missingPlanIds = MEMBERSHIP_SETTING_PLAN_ORDER.filter(
      (planId) => !existingByPlanId.has(planId),
    );

    if (missingPlanIds.length === 0) {
      const orderedSettings = MEMBERSHIP_SETTING_PLAN_ORDER.map(
        (planId) => existingByPlanId.get(planId)!,
      );
      applyMembershipPlanDurations(orderedSettings);
      // 按 MEMBERSHIP_SETTING_PLAN_ORDER 定义的顺序排列返回，
      // 不依赖 DB 查询结果的插入序
      return orderedSettings;
    }

    // 仅对缺失的 planId 执行 upsert 补齐，不覆盖已有记录的用户修改值
    await Promise.all(
      missingPlanIds.map((planId) =>
        upsertMembershipPlanSettingRecord(this.prisma, {
          planId,
          createData: this.buildCreatePayload(planId),
          patch: {
            price: DEFAULT_MEMBERSHIP_PLAN_SETTINGS[planId].price,
            ...(DEFAULT_MEMBERSHIP_PLAN_SETTINGS[planId].validDays !== null
              ? {
                  validDays: DEFAULT_MEMBERSHIP_PLAN_SETTINGS[planId].validDays,
                }
              : {}),
          },
        }),
      ),
    );

    // 重新查询以获取完整且排序正确的列表
    const allSettings = await listMembershipPlanSettingRecords(this.prisma);
    const allByPlanId = new Map<
      MembershipSettingPlanId,
      MembershipPlanSettingRecord
    >(allSettings.map((setting) => [setting.planId, setting]));

    const orderedSettings = MEMBERSHIP_SETTING_PLAN_ORDER.map(
      (planId) => allByPlanId.get(planId)!,
    );
    applyMembershipPlanDurations(orderedSettings);
    return orderedSettings;
  }

  async updatePlanSetting(
    planId: MembershipSettingPlanId,
    patch: MembershipPlanSettingPatch,
  ): Promise<MembershipPlanSettingItemDto> {
    const updatedSetting = await upsertMembershipPlanSettingRecord(
      this.prisma,
      {
        planId,
        createData: this.buildCreatePayload(planId),
        patch,
      },
    );

    // 套餐时长/价格变更后：强制刷新内存时长镜像 + 清空套餐目录进程内缓存，
    // 让到期推导与续费价格立即读到新配置
    await ensureMembershipPlanDurationsFresh(this.prisma, { force: true });
    invalidatePlanCatalogCache();

    return this.toSettingDto(updatedSetting);
  }

  toSettingDto(
    setting: MembershipPlanSettingRecord,
  ): MembershipPlanSettingItemDto {
    return {
      planId: setting.planId,
      // 历史 DB 行可能仍存着旧名称「永久会员」，展示层统一输出 AGES会员
      planName:
        setting.planId === 'lifetime'
          ? LIFETIME_PLAN_DISPLAY_NAME
          : setting.planName,
      price: setting.price,
      priceDisplay: String(setting.price / 100),
      validDays: setting.validDays,
      updatedAt: setting.updatedAt.getTime(),
    };
  }

  private buildCreatePayload(
    planId: MembershipSettingPlanId,
  ): Prisma.MembershipPlanSettingCreateArgs['data'] {
    const defaultSetting = DEFAULT_MEMBERSHIP_PLAN_SETTINGS[planId];
    return {
      planId: defaultSetting.planId,
      planName: defaultSetting.planName,
      price: defaultSetting.price,
      originalPrice: defaultSetting.originalPrice,
      durationMonths: defaultSetting.durationMonths,
      validDays: defaultSetting.validDays,
    };
  }
}
