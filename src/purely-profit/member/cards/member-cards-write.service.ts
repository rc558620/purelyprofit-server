// 商家端持卡写业务：手动增减次数、门店作废
// 写卡 + 写流水必须在同一事务内完成，读操作见 member-cards.service.ts
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
} from '@nestjs/common';
import type { MemberCard } from '@prisma/client';
import {
  PrismaService,
  TX_TIMEOUT_MEDIUM,
} from '../../../prisma/prisma.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { MarketingSharedService } from '../../marketing/marketing-shared.service';
import type { AdjustMemberCardTimesDto } from './dto/adjust-member-card-times.dto';
import type { MemberCardDto } from './dto/member-card.response.dto';
import type { VoidMemberCardDto } from './dto/void-member-card.dto';
import { applyTimesAdjustment } from './member-card-adjust.writer';
import {
  MEMBER_CARD_ADJUSTABLE_STATUS_VALUES,
  MEMBER_CARD_TIMES_KIND,
} from './member-card.constants';
import {
  applyCardVoid,
  assertCardVoidable,
  MEMBER_CARD_ALREADY_VOIDED_MESSAGE,
} from './member-card-void.writer';
import { MemberCardsService } from './member-cards.service';

/** 调次的操作人快照：员工身份优先，实操人员缺失时留空而不是伪造账号 ID */
interface CardOperator {
  staffId: number | null;
  name: string | null;
}

/** Prisma 唯一约束冲突（调次幂等键撞键） */
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

/**
 * 持卡写操作编排层。
 *
 * - 归属：写操作以卡自身归属门店为准并先过 member-card:manage 校验；
 * - 事务：调次落「卡次数 + 状态 + 流水」，任一失败整体回滚，禁止只写卡不写流水；
 * - 并发：调次走条件 updateMany，用影响行数裁决。
 */
@Injectable()
export class MemberCardsWriteService {
  private readonly logger = new Logger(MemberCardsWriteService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly marketingSharedService: MarketingSharedService,
    private readonly memberCardsService: MemberCardsService,
  ) {}

  async adjustTimes(
    user: AuthenticatedUser,
    cardId: number,
    dto: AdjustMemberCardTimesDto,
  ): Promise<MemberCardDto> {
    const card = await this.memberCardsService.getCardOrThrow(cardId);
    await this.marketingSharedService.ensureMarketingStoreAccess(
      user,
      card.storeId,
      'member-card:manage',
    );

    const operator = this.resolveOperator(user);
    const requestId = dto.requestId?.trim() ? dto.requestId.trim() : null;

    /*
     * 幂等核对必须**先于**当前余次 / 状态校验：
     * 上一次扣次已落库但响应丢失时，卡的余次已经变了（例如 3 次扣 3 次只剩 0 次），
     * 再按「当前余次是否够扣」校验必然失败，操作员就永远无法通过重试确认原操作已成功。
     */
    if (requestId !== null) {
      const replay = await this.resolveAdjustReplay(
        card.id,
        requestId,
        dto.delta,
      );
      if (replay) {
        return replay;
      }
    }

    this.assertTimesAdjustable(card);

    try {
      await this.prisma.$transaction(
        (tx) =>
          applyTimesAdjustment(tx, {
            card,
            delta: dto.delta,
            remark: dto.remark.trim(),
            operatorStaffId: operator.staffId,
            operatorName: operator.name,
            requestId,
          }),
        { timeout: TX_TIMEOUT_MEDIUM },
      );
    } catch (error) {
      /*
       * 并发同键兜底：失败原因不只一种，都必须先核对「原操作是否已落库」。
       *
       * - P2002：两个同键请求并发通过前置核对，后到的一方撞上
       *   (cardId, requestId) 唯一约束；
       * - ConflictException（条件更新命中 0 行）：首笔已把余次扣完，
       *   本笔在 `remainTimes >= |delta|` 处失败——这是并发重试最常见的一种，
       *   但它抛的是冲突而非 P2002，只看 P2002 会让操作员继续收到 409；
       * - 其他异常：状态被并发改写等。
       *
       * 判断依据只有一条：同卡 + 同请求键 + 同扣次值的 adjust 流水是否已落库。
       * 已落库说明原操作确实成功，必须按幂等返回，不能重复写库、也不能报失败；
       * 未落库则说明本次确实没成功，原样抛出由调用方保留输入重试。
       */
      if (requestId !== null) {
        const replay = await this.resolveAdjustReplay(
          card.id,
          requestId,
          dto.delta,
        );
        if (replay) {
          return replay;
        }
        // 唯一约束 (cardId, requestId) 与作废共用：撞到其它操作类型的流水时返回明确 409 而非 500
        if (
          isUniqueViolation(error) &&
          (await this.hasOtherChangeTypeAudit(card.id, requestId, 'adjust'))
        ) {
          throw new ConflictException(
            '该请求键已用于其它会员操作，请刷新后重新发起',
          );
        }
      }
      throw error;
    }

    return this.memberCardsService.buildCardDtoById(card.id);
  }

  /**
   * 解析调次幂等重放：同卡 + 同请求键的 adjust 流水已存在时，按原结果返回。
   *
   * - 流水存在且 delta 一致 → 返回当前卡（本次重试不再写任何数据）；
   * - 流水存在但 delta 不同 → 请求键被复用于另一次调整，抛冲突；
   * - 无流水 → 返回 null，由调用方按正常流程继续。
   *
   * remark 不参与比对：首笔已按原备注落库，重试时改文案不应导致「无法确认成功」，
   * 也不应再写第二条审计。
   */
  private async resolveAdjustReplay(
    cardId: number,
    requestId: string,
    delta: number,
  ): Promise<MemberCardDto | null> {
    const audit = await this.prisma.memberCardTransaction.findFirst({
      where: { cardId, changeType: 'adjust', requestId },
      select: { deltaTimes: true },
    });
    if (!audit) {
      return null;
    }

    if (audit.deltaTimes !== delta) {
      throw new ConflictException(
        '该请求键已用于另一次次数调整，请刷新后重新发起',
      );
    }

    this.logger.log(
      `[会员卡调次] cardId=${cardId} requestId=${requestId} 命中幂等流水，按原结果返回`,
    );
    return this.memberCardsService.buildCardDtoById(cardId);
  }

  /**
   * 门店作废会员卡。
   *
   * 语义：终止卡权益，**不是退款**。不发起微信退款 / 储值退款 / 银行转账，
   * 不改动关联售卡订单的支付状态、实付金额、支付时间与交易号；
   * 线下补偿由门店按自有流程另行处理，本接口只记录原因与操作审计。
   *
   * 权限：member-card:void（仅店主与非餐饮店长），按卡自身 storeId 做门店隔离，
   * 不信任前端透传的门店归属。
   *
   * 返回约定：**只有确认卡已作废且存在本请求的 void 审计流水时才返回成功**。
   * 事务回滚 / 唯一约束被别的流水占用等情形一律抛错——门店会依据「成功」去线下转账，
   * 误报成功会让一张仍生效的卡继续被开台核销。
   */
  async voidCard(
    user: AuthenticatedUser,
    cardId: number,
    dto: VoidMemberCardDto,
  ): Promise<MemberCardDto> {
    const card = await this.memberCardsService.getCardOrThrow(cardId);
    await this.marketingSharedService.ensureMarketingStoreAccess(
      user,
      card.storeId,
      'member-card:void',
    );

    const operator = this.resolveOperator(user);
    const requestId = dto.requestId?.trim() ? dto.requestId.trim() : null;

    /*
     * 事务外快速判定，但不能无条件拒绝「已作废」：
     * 写成功但响应丢失后，客户端会用同一个 requestId 重试，
     * 此时卡已是 voided——必须进入幂等核对按原成功结果返回，而不是 409。
     * 只有「键不匹配 / 未带键」才是真实的重复作废。
     */
    if (card.status === 'voided') {
      if (await this.hasVoidAudit(cardId, requestId)) {
        return this.buildConfirmedVoidDto(cardId);
      }
      throw new ConflictException(MEMBER_CARD_ALREADY_VOIDED_MESSAGE);
    }
    // 事务外先挡掉必然失败的输入（已退款等），避免白开事务
    assertCardVoidable(card.status);

    try {
      const outcome = await this.prisma.$transaction(
        (tx) =>
          applyCardVoid(tx, {
            card,
            reason: dto.reason.trim(),
            operatorStaffId: operator.staffId,
            operatorName: operator.name,
            requestId,
          }),
        { timeout: TX_TIMEOUT_MEDIUM },
      );

      this.logger.log(
        `[会员卡作废] cardId=${card.id} storeId=${card.storeId} outcome=${outcome} ` +
          `operatorStaffId=${operator.staffId ?? 'null'} requestId=${requestId ?? 'null'}`,
      );
    } catch (error) {
      /*
       * P2002 只说明「某个唯一约束冲突」，不能一概视为幂等成功：
       * 调次与作废共用 (cardId, requestId) 唯一约束，冲突可能来自调次流水；
       * 事务也可能因其他唯一约束失败而整体回滚。
       * 因此必须回查「卡确实已作废」且「存在本请求的 void 流水」，否则原样抛错。
       */
      if (requestId !== null && isUniqueViolation(error)) {
        if (await this.hasVoidAudit(cardId, requestId)) {
          return this.buildConfirmedVoidDto(cardId);
        }
        this.logger.warn(
          `[会员卡作废] cardId=${card.id} requestId=${requestId} 命中唯一约束但无对应 void 流水，按失败处理`,
        );
        if (await this.hasOtherChangeTypeAudit(cardId, requestId, 'void')) {
          throw new ConflictException(
            '该请求键已用于其它会员操作，请刷新后重新发起',
          );
        }
      }
      throw error;
    }

    return this.buildConfirmedVoidDto(cardId);
  }

  /** 检查同一 (cardId, requestId) 是否已被其它 changeType 的流水占用 */
  private async hasOtherChangeTypeAudit(
    cardId: number,
    requestId: string,
    currentChangeType: 'adjust' | 'void',
  ): Promise<boolean> {
    const other = await this.prisma.memberCardTransaction.findFirst({
      where: {
        cardId,
        requestId,
        changeType: { not: currentChangeType },
      },
      select: { id: true },
    });
    return other !== null;
  }

  /**
   * 幂等核对：卡当前确为 voided，且存在同一 requestId 的 void 审计流水。
   *
   * 两个条件缺一不可：
   * - 只看 P2002 会把他表冲突误判成功；
   * - 只看状态会把「别的请求已作废」误判成本次成功，掩盖本次写入失败。
   */
  private async hasVoidAudit(
    cardId: number,
    requestId: string | null,
  ): Promise<boolean> {
    if (requestId === null) {
      return false;
    }

    const [card, audit] = await Promise.all([
      this.prisma.memberCard.findUnique({
        where: { id: cardId },
        select: { status: true },
      }),
      this.prisma.memberCardTransaction.findFirst({
        where: { cardId, changeType: 'void', requestId },
        select: { id: true },
      }),
    ]);

    return card?.status === 'voided' && audit !== null;
  }

  /**
   * 作废成功后的响应组装，带终态断言。
   *
   * 回读的是写后最新数据：若状态不是 voided 说明作废并未真正生效，
   * 绝不能把这张卡当成功结果返回给门店。
   */
  private async buildConfirmedVoidDto(cardId: number): Promise<MemberCardDto> {
    const dto = await this.memberCardsService.buildCardDtoById(cardId);
    if (dto.status !== 'voided') {
      throw new ConflictException('作废未生效，请刷新后重试');
    }
    return dto;
  }

  private assertTimesAdjustable(card: MemberCard): void {
    if (card.kind !== MEMBER_CARD_TIMES_KIND) {
      throw new BadRequestException('时长卡不支持调整次数');
    }
    if (!MEMBER_CARD_ADJUSTABLE_STATUS_VALUES.includes(card.status)) {
      throw new ConflictException('当前会员卡状态不允许调整次数');
    }
    // 过期是 expiresAt 派生态，DB status 可能仍为 active/exhausted；调次不延长有效期，必须拦下
    if (card.expiresAt !== null && card.expiresAt.getTime() <= Date.now()) {
      throw new ConflictException('会员卡已过期，无法调整次数');
    }
    if (card.remainTimes === null) {
      throw new ConflictException('会员卡剩余次数缺失，请先核对卡片数据');
    }
  }

  private resolveOperator(user: AuthenticatedUser): CardOperator {
    const name = user.name?.trim();

    return {
      staffId: user.currentMembership?.staffId ?? null,
      name: name ? name : null,
    };
  }
}
