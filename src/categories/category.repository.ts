import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, Category } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  catalogWrite,
  checkKind,
  label,
  objectId,
  paging,
  visibleCategories,
} from '../common/catalog';
import { CreateCategoryDto, UpdateCategoryDto } from './category.dto';
import { ICategoryRepository } from './category.interface';

@Injectable()
export class CategoryRepository implements ICategoryRepository {
  constructor(private prisma: PrismaService) {}

  async create(dto: CreateCategoryDto) {
    const { hotelId, serviceId, images } = dto;
    const scope = { hotelId, serviceId };
    const names = label(dto.name);
    return catalogWrite(
      this.prisma,
      serviceId,
      hotelId,
      async (tx, service) => {
        if (service.sharedMenu) {
          if (dto.parentId)
            throw new BadRequestException(
              'Shared categories cannot have a parent',
            );
          const kind = dto.kind ?? 'MAIN';
          checkKind(kind);
          if (kind === 'SUB') {
            const existing = await tx.category.findFirst({
              where: { ...scope, kind, normalizedName: names.normalizedName },
            });
            if (existing) return existing;
          }
          return tx.category.create({
            data: { ...scope, ...names, kind, images },
          });
        }
        if (dto.kind)
          throw new BadRequestException(
            'Enable the shared menu for this service first',
          );
        if (dto.parentId) await this.validParent(tx, dto.parentId, scope);
        return tx.category.create({
          data: {
            ...scope,
            name: names.name,
            images,
            parentId: dto.parentId || null,
          },
        });
      },
    );
  }

  private async validParent(
    tx: Prisma.TransactionClient,
    id: string,
    scope: { hotelId: string; serviceId: string },
  ) {
    const parent = await tx.category.findFirst({
      where: { ...scope, id: objectId(id) },
    });
    if (!parent || parent.parentId || parent.kind)
      throw new BadRequestException('Invalid parent category');
  }

  async findAll(query: Record<string, any>) {
    const { limit, skip } = paging(query);
    const { hotelId, serviceId, kind, search } = query;
    checkKind(kind);
    const where: Prisma.CategoryWhereInput = {
      ...(kind ? { kind } : visibleCategories),
      ...(hotelId && { hotelId: objectId(hotelId) }),
      ...(serviceId && { serviceId: objectId(serviceId) }),
      ...(search && {
        name: { contains: String(search), mode: 'insensitive' },
      }),
    };
    const order = query.sortOrder === 'desc' ? 'desc' : 'asc';
    const deferred = query.images === 'deferred';
    const rowsForPage = await this.prisma.category.findMany({
      where,
      omit: { images: deferred },
      skip,
      take: limit,
      orderBy: [
        query.sortBy === 'createdAt' ? { createdAt: order } : { name: order },
        { id: 'asc' },
      ],
    });
    const items = rowsForPage.map(c => ({
      ...c, images: deferred ? ['/guest/media/category/' + c.id + '?v=' + c.updatedAt.getTime()] : c.images,
    }));
    if (query.usage !== 'true' || !serviceId) return items;
    const counts = new Map<string, number>();
    const rows = await this.prisma.product.findMany({
      where: { serviceId, hotelId },
      select: { subcategoryIds: true },
    });
    for (const row of rows)
      for (const id of row.subcategoryIds)
        counts.set(id, (counts.get(id) ?? 0) + 1);
    return items.map(c => ({ ...c, usageCount: counts.get(c.id) ?? 0 }));
  }

  async findOne(id: string) {
    return this.prisma.category.findUnique({ where: { id } });
  }
  async findByHotel(hotelId: string) {
    return this.prisma.category.findMany({
      where: { hotelId, ...visibleCategories },
    });
  }
  async findByService(serviceId: string) {
    return this.prisma.category.findMany({
      where: { serviceId, ...visibleCategories },
    });
  }
  private async modify<T>(
    id: string,
    run: (tx: Prisma.TransactionClient, current: Category) => Promise<T>,
  ) {
    const item = await this.findOne(id);
    if (!item) throw new NotFoundException();
    return catalogWrite(this.prisma, item.serviceId, item.hotelId, async tx => {
      const current = await tx.category.findUniqueOrThrow({ where: { id } });
      if (current.kind === 'LEGACY')
        throw new ConflictException('This category has been migrated');
      return run(tx, current);
    });
  }
  async update(id: string, dto: UpdateCategoryDto) {
    return this.modify(id, async (tx, current) => {
      const { hotelId, serviceId, kind } = current;
      const data: Prisma.CategoryUncheckedUpdateInput = { images: dto.images };
      if (dto.name !== undefined) {
        const names = label(dto.name);
        data.name = names.name;
        if (kind) {
          data.normalizedName = names.normalizedName;
          if (
            kind === 'SUB' &&
            (await tx.category.count({
              where: {
                hotelId,
                serviceId,
                kind,
                normalizedName: names.normalizedName,
                id: { not: id },
              },
            }))
          )
            throw new ConflictException(
              'This shared subcategory already exists',
            );
        }
      }
      if (dto.parentId !== undefined) {
        if (kind)
          throw new BadRequestException(
            'Shared categories cannot be reparented',
          );
        if (dto.parentId)
          await this.validParent(tx, dto.parentId, { hotelId, serviceId });
        data.parentId = dto.parentId;
      }
      return tx.category.update({ where: { id }, data });
    });
  }
  async remove(id: string) {
    return this.modify(id, async (tx, current) => {
      if (
        await tx.product.count({
          where: { OR: [{ categoryId: id }, { subcategoryIds: { has: id } }] },
        })
      )
        throw new ConflictException(
          'Move or unassign all products before deleting this category.',
        );
      if (
        await tx.category.count({
          where: { parentId: id, ...visibleCategories },
        })
      )
        throw new ConflictException('Move or delete child categories first.');
      // Aliases are no longer valid if either side has been removed.
      if (current.kind)
        await tx.category.deleteMany({
          where: { kind: 'LEGACY', OR: [{ parentId: id }, { sharedId: id }] },
        });
      await tx.category.delete({ where: { id } });
    });
  }
  async countChildren(parentId: string) {
    return this.prisma.category.count({ where: { parentId } });
  }
}
