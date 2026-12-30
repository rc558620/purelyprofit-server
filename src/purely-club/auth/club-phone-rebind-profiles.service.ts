import { CLUB_AUTH_ERROR_CODE, clubAuthError } from './club-auth.errors';
import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { buildClubMemberDisplayName } from '../../purely-profit/auth/auth.utils';

/** 按门店统计条数，用于「同店同号必须唯一命中」判定 */
function countByStoreId(items: { storeId: number }[]): Map<number, number> {
  const counts = new Map<number, number>();
  for (const item of items) {
    counts.set(item.storeId, (counts.get(item.storeId) ?? 0) + 1);
  }
  return counts;
}

/**
 * 一次换绑涉及的账号与新旧手机号。
 *
 * 档案同步的各个方法都要同时用到这三项，收敛成单一入参对象，避免每个方法都摆 4~5 个
 * 位置参数——参数一多，调用点顺序写反时类型系统也拦不住。
 */
export interface ClubPhoneRebindChange {
  /** club 账号 id（users.id），档案同步的主锚点 */
  userId: number;
  /** 换绑前手机号（可能是微信占位值 club_wechat:{openid}） */
  previousPhone: string;
  /** 换绑后手机号 */
  nextPhone: string;
}

/**
 * 换绑手机号的**档案同步**子服务：Member / MarketingCustomer 的 phone 与自动展示名。
 *
 * 与 `ClubPhoneRebindService` 的分工：
 * - 主服务负责校验（同号 / 他人占用 / 跨产品线 / 冷静期 / 验证码）、事务编排与
 *   登录态轮换；
 * - 本服务只负责事务内的「认领孤儿档案 → 算门店范围 → 门店维度唯一性校验 →
 *   批量落盘」，**不自行开启事务**，也不在事务外做任何写。
 *
 * 定位口径（为什么主锚点是 clubUserId、而不是按 phone 批量改）见
 * `syncPhoneAcrossProfiles` 的注释。
 */
@Injectable()
export class ClubPhoneRebindProfilesService {
  private readonly logger = new Logger(ClubPhoneRebindProfilesService.name);

  /**
   * 写入前准备：认领孤儿档案 → 算出门店范围 → 校验门店维度手机号唯一性。
   *
   * 三件事都必须在 `tx.user.update` 之前完成：
   * 1. **认领孤儿档案**（`claimUnboundCustomers`）：历史「邀请码入店」路径创建的
   *    顾客档案没带 `clubUserId`，不认领就整店漏同步；
   * 2. **算出门店范围**：取三处并集（见方法内的说明）。只按营销顾客档案算门店，
   *    会漏掉「有 Member 但没有 MarketingCustomer」的历史门店；
   * 3. **门店维度手机号唯一性**：商家端改手机号走 `ensureUniquePhone`
   *    （storeId + phone 唯一），换绑是批量 update，必须补同等校验，否则同门店
   *    会留下两条同号档案，`marketing-consumption-link` 按 `(storeId, phone)`
   *    findFirst 关联时可能把消费挂到错误档案上。
   *
   * @returns 需要同步的会员档案所在门店 id（去重）
   */
  async prepareRebindTargets(
    tx: Prisma.TransactionClient,
    change: ClubPhoneRebindChange,
  ): Promise<number[]> {
    const { userId, previousPhone, nextPhone } = change;

    // 认领步骤直接回传「认领后本人在该门店已有绑定顾客档案」的门店集合，
    // 不再按 `clubUserId` 重查一次同一张表：改动前同一条事务里
    // `claimUnboundCustomers` 与这里各扫一遍 `marketing_customers`，
    // 而两次扫描只差「本事务刚认领的那几行」，重复扫描纯属浪费行锁持有时间。
    const customerStoreIds = await this.claimUnboundCustomers(
      tx,
      userId,
      previousPhone,
    );

    // 门店范围取三处并集：
    // 1. 已绑定的营销顾客档案（含本事务刚认领的，见上）；
    // 2. 已绑定 clubUserId 的会员档案 —— 覆盖「有 Member 但没有 MarketingCustomer」
    //    的历史门店，只按 1 算会整店漏同步；
    // 3. 仍靠旧号关联的无主会员档案 —— 覆盖从未写过 clubUserId 的存量数据。
    //    与 `claimUnboundCustomers` 同前提：此刻持有旧号的 club 用户就是本人
    //    （`users.wechat_phone` 唯一，不存在第二个 club 账号握着同一个号）。
    const [boundMembers, unboundMembers] = await Promise.all([
      tx.member.findMany({
        where: { clubUserId: userId },
        select: { storeId: true },
      }),
      tx.member.findMany({
        where: { phone: previousPhone, clubUserId: null },
        select: { storeId: true },
      }),
    ]);

    const storeIds = [
      ...new Set([
        ...customerStoreIds,
        ...boundMembers.map((item) => item.storeId),
        ...unboundMembers.map((item) => item.storeId),
      ]),
    ];

    if (storeIds.length === 0) return storeIds;

    const conflictingCustomer = await tx.marketingCustomer.findFirst({
      where: {
        storeId: { in: storeIds },
        phone: nextPhone,
        // 仅放过本人名下的档案。clubUserId 为 null 的历史/手工建档在 SQL 中
        // 不满足 `<> userId`（NULL 参与比较结果为 unknown），必须显式纳入拦截，
        // 否则会误改他人档案
        OR: [{ clubUserId: null }, { clubUserId: { not: userId } }],
        deletedAt: null,
      },
      select: { id: true, storeId: true },
    });
    if (conflictingCustomer) {
      throw new ConflictException(
        clubAuthError(
          CLUB_AUTH_ERROR_CODE.RULE_PHONE_OCCUPIED_BY_OTHER_CUSTOMER,
          '该手机号已被门店内的其他顾客档案占用，请联系商家处理后再换绑',
        ),
      );
    }

    // 会员档案同样要查一遍：只校验顾客档案的话，同店可能留下两条同号**会员**，
    // 而 `getSnapshotByStoreAndPhone`、`joinStoreByInviteCode` 的封禁判定都按
    // `(storeId, phone)` findFirst 命中，会把别人的会员档当成自己的。
    const conflictingMember = await tx.member.findFirst({
      where: {
        storeId: { in: storeIds },
        phone: nextPhone,
        // 同上：clubUserId 为 null 的会员档案同样视为他人占号
        OR: [{ clubUserId: null }, { clubUserId: { not: userId } }],
        deletedAt: null,
      },
      select: { id: true, storeId: true },
    });
    if (conflictingMember) {
      throw new ConflictException(
        clubAuthError(
          CLUB_AUTH_ERROR_CODE.RULE_PHONE_OCCUPIED_BY_OTHER_MEMBER,
          '该手机号已被门店内的其他会员档案占用，请联系商家处理后再换绑',
        ),
      );
    }

    return storeIds;
  }

  /**
   * 换绑时把该用户在**所有门店**的档案由旧号改为新号。
   *
   * 两条定位路径，按「档案是否已经带上本人身份锚点」区分：
   *
   * | 路径 | 定位方式 | 覆盖的档案 |
   * |---|---|---|
   * | 主锚点 | `clubUserId = userId` | 回填迁移写过的存量档案、以及所有有该列的档案 |
   * | 兜底 | `(storeId, phone = 旧号, clubUserId IS NULL)` 且**同店唯一命中** | 从未写过 `clubUserId` 的历史档案 |
   *
   * 为什么不继续用「门店 + 旧号」作为唯一口径（`members.club_user_id` 出现前的写法）：
   *
   * 1. **漏更新**：`clubUserId` 已绑定但 `phone` 不再是旧号的档案（商家端改过会员
   *    手机号、或同号多条里 phone 被历史改写过）命中 0 条 —— 若该档案
   *    `clubUserId` 为 null，`findAccessibleStores` 的第 2 层就失配，用户当场失去
   *    该门店；
   * 2. **串改他人**：同门店存在另一条 `phone = 旧号` 的档案（他人档案或商家手工
   *    建档）会被一并改成新号。商家端自己改手机号时特意要求「同店唯一命中」才改
   *    （见 `marketing-customers.service.ts`），换绑没有理由比它更宽松。
   *
   * 主锚点那一步**不带门店限定**：`clubUserId = userId` 本身就锁定了身份，
   * 且能顺带覆盖「有 Member 但没有 MarketingCustomer」的历史门店
   * （`storeIds` 之外的门店也会被同步）。
   *
   * 两处都**不过滤 `deletedAt`**：软删除的档案仍然参与 `findAccessibleStores` 的
   * `members.some(...)` 匹配（该查询没有过滤 deletedAt）。残留一条旧号档案，
   * 就足以让后续绑定了该旧号的**另一个用户**看到本用户的门店与会员数据。
   *
   * `storeIds` 由 `prepareRebindTargets` 在写入前算好（认领孤儿 + 冲突校验），
   * 这里只负责把变更落盘，两步分开是为了让失败停在任何写入之前。
   */
  async syncPhoneAcrossProfiles(
    tx: Prisma.TransactionClient,
    change: ClubPhoneRebindChange,
    storeIds: number[],
  ): Promise<void> {
    const { userId, previousPhone, nextPhone } = change;

    const customerResult = await tx.marketingCustomer.updateMany({
      where: { clubUserId: userId },
      data: { phone: nextPhone },
    });

    // 主锚点：与 buildMemberIdentityWhere 第 1 层同源，不依赖 customerId
    // （现存 Member 的 customer_id 全为 null，按它定位会命中 0 条）。
    const memberResult = await tx.member.updateMany({
      where: { clubUserId: userId },
      data: { phone: nextPhone },
    });

    // 兜底：仍无 clubUserId 的存量档案，只在「同店唯一命中」时改。
    const unboundMemberIds = await this.resolveUnboundMemberIds(
      tx,
      storeIds,
      previousPhone,
    );
    const unboundMemberResult =
      unboundMemberIds.length > 0
        ? await tx.member.updateMany({
            where: { id: { in: unboundMemberIds } },
            data: { phone: nextPhone },
          })
        : { count: 0 };

    // 同步自动生成的展示名：由旧号派生的「纯利会员XXXX」对新号已无意义，
    // 商家端会一直显示旧号后 4 位。仅当名字确实是自动生成的那个才改，
    // 避免覆盖商家在 purelyProfit 手动改过的名字。
    // 必须放在 phone 更新之后——where 用的是新号。
    const previousAutoName = buildClubMemberDisplayName(previousPhone);
    const nextAutoName = buildClubMemberDisplayName(nextPhone);

    const renamedCustomerResult = await tx.marketingCustomer.updateMany({
      where: { clubUserId: userId, phone: nextPhone, name: previousAutoName },
      data: { name: nextAutoName },
    });
    const renamedMemberResult = await tx.member.updateMany({
      where: {
        phone: nextPhone,
        name: previousAutoName,
        OR: [
          { clubUserId: userId },
          ...(unboundMemberIds.length > 0
            ? [{ id: { in: unboundMemberIds } }]
            : []),
        ],
      },
      data: { name: nextAutoName },
    });

    this.logger.log(
      `rebindPhone 同步档案：尾号 ${previousPhone.slice(-4)} → ${nextPhone.slice(-4)}，user ${userId}，` +
        `门店 ${storeIds.length} 家，` +
        `MarketingCustomer phone ${customerResult.count} 条 / name ${renamedCustomerResult.count} 条，` +
        `Member phone ${memberResult.count} 条（clubUserId）+ ${unboundMemberResult.count} 条（无主兜底）/ ` +
        `name ${renamedMemberResult.count} 条`,
    );
  }

  /**
   * 挑出可以安全改号的**无主**会员档案（`clubUserId IS NULL`）。
   *
   * 只改「该门店内同号无主档案恰好一条」的记录；若同店同号有多条，既不批量改写
   * 也不静默留在旧号（留在旧号会让本人换绑后当场丢失门店/会员资产，且残留的无主档案
   * 可能被后续绑定旧号的他人按 phone 兜底命中），而是抛 409 让整事务回滚、阻断换绑。
   *
   * 不按 `deletedAt` 过滤，理由见 `syncPhoneAcrossProfiles` 的注释。
   */
  private async resolveUnboundMemberIds(
    tx: Prisma.TransactionClient,
    storeIds: number[],
    previousPhone: string,
  ): Promise<number[]> {
    if (storeIds.length === 0) return [];

    const candidates = await tx.member.findMany({
      where: {
        storeId: { in: storeIds },
        phone: previousPhone,
        clubUserId: null,
      },
      select: { id: true, storeId: true },
    });

    const storeCounts = countByStoreId(candidates);
    if ([...storeCounts.values()].some((count) => count > 1)) {
      throw new ConflictException(
        clubAuthError(
          CLUB_AUTH_ERROR_CODE.RULE_MEMBER_PROFILE_CONFLICT,
          '部分门店存在同手机号的多条历史会员档案，请联系商家合并后重试',
        ),
      );
    }

    return candidates.map((candidate) => candidate.id);
  }

  /**
   * 认领「同手机号、但未绑定 club 用户」的历史顾客档案。
   *
   * 认领条件（四条同时满足）：
   * 1. `phone = previousPhone`（本用户换号前正在使用的号码）；
   * 2. `clubUserId IS NULL` 且 `deletedAt IS NULL`；
   * 3. 该门店本人尚未有已绑定顾客档案；
   * 4. 该门店同号孤儿顾客档案**恰好一条**。
   *
   * 第 3、4 条任一不满足时说明存在重复/归属不明的历史档案：不随便挑一条挂到本人
   * （会连带错拿他人的储值/积分档案），也不留在旧号（后续持旧号者会按 phone 兜底命中），
   * 直接阻断本次换绑，由商家合并处理后再重试（验证码在事务提交后才清理，可原码重试）。
   *
   * @returns 认领后「本人已有绑定顾客档案」的门店 id（原绑定 + 实际认领成功）
   */
  private async claimUnboundCustomers(
    tx: Prisma.TransactionClient,
    userId: number,
    previousPhone: string,
  ): Promise<number[]> {
    const boundCustomers = await tx.marketingCustomer.findMany({
      where: { clubUserId: userId },
      select: { storeId: true },
    });
    const boundStoreIds = [
      ...new Set(boundCustomers.map((item) => item.storeId)),
    ];
    const boundStoreSet = new Set(boundStoreIds);

    const unboundCustomers = await tx.marketingCustomer.findMany({
      where: {
        phone: previousPhone,
        clubUserId: null,
        deletedAt: null,
      },
      select: { id: true, storeId: true },
    });

    const storeCounts = countByStoreId(unboundCustomers);
    const hasAmbiguousStore = [...storeCounts.entries()].some(
      ([storeId, count]) => count > 1 || boundStoreSet.has(storeId),
    );
    if (hasAmbiguousStore) {
      throw new ConflictException(
        clubAuthError(
          CLUB_AUTH_ERROR_CODE.RULE_CUSTOMER_PROFILE_CONFLICT,
          '部分门店存在重复或冲突的历史顾客档案，为避免错认资产，请联系商家处理后再换绑',
        ),
      );
    }

    if (unboundCustomers.length === 0) {
      return boundStoreIds;
    }

    const claimIds = unboundCustomers.map((item) => item.id);
    // 保留 `clubUserId: null` 前置条件：并发被抢先认领的行不会覆盖到他人名下。
    const result = await tx.marketingCustomer.updateMany({
      where: { id: { in: claimIds }, clubUserId: null },
      data: { clubUserId: userId },
    });

    // 全数认领成功直接复用门店集合；只有并发导致部分未命中时才回查真实归属，
    // 避免把未认领成功的门店混入后续范围与统计。
    const claimedStoreIds =
      result.count === claimIds.length
        ? unboundCustomers.map((item) => item.storeId)
        : (
            await tx.marketingCustomer.findMany({
              where: { id: { in: claimIds }, clubUserId: userId },
              select: { storeId: true },
            })
          ).map((item) => item.storeId);

    if (result.count > 0) {
      this.logger.log(
        `rebindPhone 认领孤儿顾客档案：user ${userId}，${result.count} 条，` +
          `门店 [${claimedStoreIds.join(', ')}]`,
      );
    }

    return [...new Set([...boundStoreIds, ...claimedStoreIds])];
  }
}
