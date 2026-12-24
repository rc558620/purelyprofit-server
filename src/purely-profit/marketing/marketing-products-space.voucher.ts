// 非餐饮空间套餐 → 普通团购券互转落库：当前套餐版本清零，历史版本保留供已售券追溯
import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { UpdateMarketingProductDto } from './dto/marketing-product.dto';
import type { MarketingProductRow } from './marketing.types';
import {
  assertOriginalPriceNotLessThanPrice,
  resolveUpdatedProductBilling,
} from './marketing-products.billing';
import { resolveSpaceEffectiveFields } from './marketing-products-space.helpers';
import {
  MARKETING_PRODUCT_ROW_INCLUDE,
  buildProductUpdateData,
  toProductRow,
} from './marketing-products.mapper';

/** 团购套餐 → 普通团购券：并发条件更新商品行并回读最新商品 */
export const convertSpacePackageToVoucherRow = async (
  prisma: PrismaService,
  product: MarketingProductRow,
  dto: UpdateMarketingProductDto,
): Promise<MarketingProductRow> => {
  const effective = resolveSpaceEffectiveFields(product, dto);
  assertOriginalPriceNotLessThanPrice(
    effective.priceYuan,
    effective.originalPriceYuan,
  );
  const billing = resolveUpdatedProductBilling(product, {
    ...dto,
    type: 'voucher',
  });
  const data = buildProductUpdateData({ dto, billing, packageVersion: 0 });
  const baseData: Prisma.MarketingProductUncheckedUpdateManyInput = {
    ...data,
    type: 'voucher',
    usage: 'space',
  };
  const hasStockCondition = dto.stock != null && dto.stockBase !== undefined;
  const { stock: _stock, ...rest } = baseData;
  const updateData: Prisma.MarketingProductUncheckedUpdateManyInput = {
    ...rest,
    ...(hasStockCondition && dto.stock != null ? { stock: dto.stock } : {}),
  };
  const where: Prisma.MarketingProductWhereInput = {
    id: product.id,
    packageVersion: product.packageVersion,
    ...(hasStockCondition ? { stock: dto.stockBase } : {}),
  };
  const saved = await prisma.marketingProduct.updateMany({
    where,
    data: updateData,
  });
  if (saved.count !== 1) {
    throw new ConflictException(
      hasStockCondition
        ? '商品套餐或库存已变化，请刷新后重试'
        : '商品套餐已被其他店员更新，请刷新后重试',
    );
  }
  const latest = await prisma.marketingProduct.findUniqueOrThrow({
    where: { id: product.id },
    include: MARKETING_PRODUCT_ROW_INCLUDE,
  });
  return toProductRow(latest);
};
