import { Injectable } from '@nestjs/common';
import { Prisma, type CostRecord } from '@prisma/client';
import { toOptionalText } from '../../commerce/commerce.utils';
import { getPayrollCostDate, toCostDbCents } from './costs.domain';
import type {
  PayrollComponentCostUpsertInput,
  PayrollCostUpsertInput,
  SyncPayrollCostInput,
  SyncPurchaseCostInput,
} from './costs.types';

/**
 * cost_records 的业务唯一键是原生 Partial Unique Index，Prisma 不识别，
 * 并发 create 只会以 P2002 暴露出来，需要调用方自行降级处理。
 */
const isUniqueConstraintError = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  error.code === 'P2002';

/**
 * 跨模块成本自动沉淀：采购单、工资确认等业务在自身事务内调用本服务，
 * 把结果同步成 `cost_records` 记录。
 *
 * 与手工记账（`CostsWriteService`）分开：这里不涉及权限校验、幂等键与缓存失效，
 * 只保证「按业务键幂等 upsert」，两侧可独立演进。
 */
@Injectable()
export class CostsSyncService {
  async deletePurchaseCostRecord(
    transaction: Prisma.TransactionClient,
    storeId: number,
    purchaseOrderId: number,
  ): Promise<void> {
    await transaction.costRecord.deleteMany({
      where: {
        storeId,
        sourceType: 'purchase',
        purchaseOrderId,
      },
    });
  }

  async syncPurchaseCost(
    transaction: Prisma.TransactionClient,
    input: SyncPurchaseCostInput,
  ): Promise<CostRecord> {
    // @@unique 已改为 Partial Unique Index（原生 SQL），Prisma 不识别，
    // 需要先 findFirst 再 update/create 实现 upsert 语义
    const existing = await this.findPurchaseCost(
      transaction,
      input.storeId,
      input.purchaseOrderId,
    );
    if (existing) {
      return transaction.costRecord.update({
        where: { id: existing.id },
        data: this.toPurchaseCostFields(input),
      });
    }

    try {
      return await transaction.costRecord.create({
        data: {
          storeId: input.storeId,
          purchaseOrderId: input.purchaseOrderId,
          sourceType: 'purchase',
          type: 'variable',
          category: 'purchase',
          ...this.toPurchaseCostFields(input),
        },
      });
    } catch (error: unknown) {
      // B7-fix: 并发 create 触发 partial unique index 冲突时，降级为 update
      if (!isUniqueConstraintError(error)) {
        throw error;
      }
      const retryExisting = await this.findPurchaseCost(
        transaction,
        input.storeId,
        input.purchaseOrderId,
      );
      if (!retryExisting) {
        throw error;
      }
      return transaction.costRecord.update({
        where: { id: retryExisting.id },
        data: this.toPurchaseCostFields(input),
      });
    }
  }

  async syncPayrollCosts(
    transaction: Prisma.TransactionClient,
    input: SyncPayrollCostInput,
  ): Promise<void> {
    if (!input.actualSalary || input.actualSalary <= 0) {
      await transaction.costRecord.deleteMany({
        where: {
          storeId: input.storeId,
          payrollId: input.payrollId,
          sourceType: 'payroll_salary',
        },
      });
    } else {
      await this.upsertPayrollCostRecord(transaction, {
        storeId: input.storeId,
        payrollId: input.payrollId,
        operatorStaffId: input.operatorStaffId,
        sourceType: 'payroll_salary',
        title: `${input.employeeName}${input.month}工资`,
        type: 'fixed',
        category: 'salary',
        amount: input.actualSalary,
        note: input.note,
        month: input.month,
      });
    }

    await this.upsertPayrollComponentCostRecord(transaction, {
      storeId: input.storeId,
      payrollId: input.payrollId,
      operatorStaffId: input.operatorStaffId,
      sourceType: 'payroll_insurance',
      title: `${input.employeeName}${input.month}社保`,
      category: 'insurance',
      amount: input.socialInsurance,
      month: input.month,
    });

    await this.upsertPayrollComponentCostRecord(transaction, {
      storeId: input.storeId,
      payrollId: input.payrollId,
      operatorStaffId: input.operatorStaffId,
      sourceType: 'payroll_provident_fund',
      title: `${input.employeeName}${input.month}公积金`,
      category: 'provident_fund',
      amount: input.housingFund,
      month: input.month,
    });
  }

  private async upsertPayrollComponentCostRecord(
    transaction: Prisma.TransactionClient,
    input: PayrollComponentCostUpsertInput,
  ): Promise<void> {
    if (input.amount === undefined || input.amount <= 0) {
      await transaction.costRecord.deleteMany({
        where: {
          storeId: input.storeId,
          payrollId: input.payrollId,
          sourceType: input.sourceType,
        },
      });
      return;
    }

    await this.upsertPayrollCostRecord(transaction, {
      storeId: input.storeId,
      payrollId: input.payrollId,
      operatorStaffId: input.operatorStaffId,
      sourceType: input.sourceType,
      title: input.title,
      type: 'fixed',
      category: input.category,
      amount: input.amount,
      month: input.month,
    });
  }

  private async upsertPayrollCostRecord(
    transaction: Prisma.TransactionClient,
    input: PayrollCostUpsertInput,
  ): Promise<CostRecord> {
    // @@unique 已改为 Partial Unique Index（原生 SQL），Prisma 不识别，
    // 需要先 findFirst 再 update/create 实现 upsert 语义
    const existing = await this.findPayrollCost(
      transaction,
      input.storeId,
      input.payrollId,
      input.sourceType,
    );
    if (existing) {
      return transaction.costRecord.update({
        where: { id: existing.id },
        data: this.toPayrollCostFields(input),
      });
    }

    try {
      return await transaction.costRecord.create({
        data: {
          storeId: input.storeId,
          payrollId: input.payrollId,
          sourceType: input.sourceType,
          ...this.toPayrollCostFields(input),
        },
      });
    } catch (error: unknown) {
      // B7-fix: 并发 create 触发 partial unique index 冲突时，降级为 update
      if (!isUniqueConstraintError(error)) {
        throw error;
      }
      const retryExisting = await this.findPayrollCost(
        transaction,
        input.storeId,
        input.payrollId,
        input.sourceType,
      );
      if (!retryExisting) {
        throw error;
      }
      return transaction.costRecord.update({
        where: { id: retryExisting.id },
        data: this.toPayrollCostFields(input),
      });
    }
  }

  private findPurchaseCost(
    transaction: Prisma.TransactionClient,
    storeId: number,
    purchaseOrderId: number,
  ): Promise<CostRecord | null> {
    return transaction.costRecord.findFirst({
      where: {
        storeId,
        sourceType: 'purchase',
        purchaseOrderId,
      },
    });
  }

  private findPayrollCost(
    transaction: Prisma.TransactionClient,
    storeId: number,
    payrollId: number,
    sourceType: PayrollCostUpsertInput['sourceType'],
  ): Promise<CostRecord | null> {
    return transaction.costRecord.findFirst({
      where: {
        storeId,
        sourceType,
        payrollId,
      },
    });
  }

  private toPurchaseCostFields(input: SyncPurchaseCostInput) {
    return {
      operatorStaffId: input.operatorStaffId,
      title: input.title,
      amount: toCostDbCents(input.amount),
      note: toOptionalText(input.note) ?? null,
      date: input.date,
    };
  }

  private toPayrollCostFields(input: PayrollCostUpsertInput) {
    return {
      operatorStaffId: input.operatorStaffId,
      title: input.title,
      type: input.type,
      category: input.category,
      amount: toCostDbCents(input.amount),
      note: toOptionalText(input.note) ?? null,
      date: getPayrollCostDate(input.month),
    };
  }
}
