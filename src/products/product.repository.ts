import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  catalogWrite,
  objectId,
  paging,
  visibleCategories,
} from '../common/catalog';
import { CreateProductDto, UpdateProductDto } from './product.dto';
import { IProductRepository } from './product.interface';

type Scope = { hotelId: string; serviceId: string };
async function assignments(
  tx: Prisma.TransactionClient,
  scope: Scope,
  shared: boolean,
  categoryId: string,
  ids: string[],
) {
  const category = await tx.category.findFirst({
    where: { ...scope, id: objectId(categoryId) },
  });
  if (!category)
    throw new BadRequestException('Invalid category for this service');
  if (!shared) {
    if (ids.length)
      throw new BadRequestException(
        'This service does not use shared subcategories',
      );
    return { categoryId: category.id };
  }
  let main = category;
  const selected = new Set(ids.map(objectId));
  if (category.kind === 'LEGACY') {
    main = await tx.category.findFirst({
      where: { ...scope, id: category.parentId },
    });
    selected.add(category.sharedId);
  }
  if (main?.kind !== 'MAIN')
    throw new BadRequestException('Select a main category');
  const subcategoryIds = [...selected];
  if (
    selected.size &&
    (await tx.category.count({
      where: { ...scope, kind: 'SUB', id: { in: subcategoryIds } },
    })) !== selected.size
  )
    throw new BadRequestException(
      'Invalid shared subcategory for this service',
    );
  return { categoryId: main.id, subcategoryIds };
}

@Injectable()
export class ProductRepository implements IProductRepository {
  constructor(private prisma: PrismaService) {}
  async create(dto: CreateProductDto) {
    const { serviceId, hotelId, name, description, price, images } = dto;
    return catalogWrite(
      this.prisma,
      serviceId,
      hotelId,
      async (tx, service) => {
        const links = await assignments(
          tx,
          { hotelId, serviceId },
          service.sharedMenu,
          dto.categoryId,
          dto.subcategoryIds ?? [],
        );
        return tx.product.create({
          data: {
            serviceId,
            hotelId,
            name,
            description,
            price,
            images,
            ...links,
          },
        });
      },
    );
  }
  async update(id: string, dto: UpdateProductDto) {
    const item = await this.findOne(id);
    if (!item) throw new NotFoundException();
    const { serviceId, hotelId } = item;
    return catalogWrite(
      this.prisma,
      serviceId,
      hotelId,
      async (tx, service) => {
        const current = await tx.product.findUniqueOrThrow({ where: { id } });
        const links = await assignments(
          tx,
          { hotelId, serviceId },
          service.sharedMenu,
          dto.categoryId ?? current.categoryId,
          dto.subcategoryIds ?? current.subcategoryIds,
        );
        const { name, description, price, images } = dto;
        return tx.product.update({
          where: { id },
          data: { name, description, price, images, ...links },
        });
      },
    );
  }

  async findAll(query: Record<string, any>) {
    const { page, limit, skip } = paging(query);
    const scope = {
      ...(query.hotelId && { hotelId: objectId(query.hotelId) }),
      ...(query.serviceId && { serviceId: objectId(query.serviceId) }),
    };
    const where: Prisma.ProductWhereInput = { ...scope };
    const selected = new Set<string>();
    if (query.subcategoryIds) {
      if (typeof query.subcategoryIds !== 'string')
        throw new BadRequestException('Use comma-separated IDs');
      for (const value of query.subcategoryIds.split(','))
        selected.add(objectId(value.trim()));
    }
    if (query.categoryId) {
      const id = objectId(query.categoryId);
      const cat = await this.prisma.category.findFirst({
        where: { ...scope, id },
        select: { kind: true, parentId: true, sharedId: true },
      });
      if (!cat) return { data: [], total: 0, page, limit };
      if (cat.kind === 'LEGACY') {
        where.categoryId = cat.parentId;
        selected.add(cat.sharedId);
      } else if (cat.kind === 'SUB') selected.add(id);
      else where.categoryId = id;
    }
    if (selected.size) {
      const ids = [...selected];
      const count = await this.prisma.category.count({
        where: { ...scope, id: { in: ids }, kind: 'SUB' },
      });
      if (count !== ids.length)
        throw new BadRequestException('Invalid shared subcategory');
      where.subcategoryIds = { hasEvery: ids };
    }
    const search = String(query.search ?? '')
      .trim()
      .toLowerCase();
    if (search) {
      if (search.length > 160)
        throw new BadRequestException('Search is too long');
      const categories = await this.prisma.category.findMany({
        where: { ...scope, ...visibleCategories },
        select: { id: true, name: true, kind: true },
      });
      // Each word may match a different field, but all must match the same product.
      where.AND = [...new Set(search.split(/\s+/))].map(word => {
        const matches = categories.filter(c =>
          c.name.toLowerCase().includes(word),
        );
        const roots = matches.filter(c => c.kind !== 'SUB').map(c => c.id);
        const subs = matches.filter(c => c.kind === 'SUB').map(c => c.id);
        const OR: Prisma.ProductWhereInput[] = [
          { name: { contains: word, mode: 'insensitive' } },
        ];
        if (roots.length) OR.push({ categoryId: { in: roots } });
        if (subs.length) OR.push({ subcategoryIds: { hasSome: subs } });
        return { OR };
      });
    }
    const sortBy = ['price', 'createdAt', 'updatedAt'].includes(query.sortBy)
      ? query.sortBy
      : 'name';
    const orderBy: Prisma.ProductOrderByWithRelationInput[] = [
      { [sortBy]: query.sortOrder === 'desc' ? 'desc' : 'asc' },
      { id: 'asc' },
    ];
    if (query.images === 'deferred') {
      const [rows, total] = await Promise.all([
        this.prisma.product.findMany({
          where, skip, take: limit, orderBy, omit: { images: true },
        }),
        this.prisma.product.count({ where }),
      ]);
      const data = rows.map(p => ({
        ...p, images: ['/guest/media/product/' + p.id + '?v=' + p.updatedAt.getTime()],
      }));
      return { data, total, page, limit };
    }
    const [data, total] = await this.prisma.$transaction([
      this.prisma.product.findMany({ where, skip, take: limit, orderBy }),
      this.prisma.product.count({ where }),
    ]);
    return { data, total, page, limit };
  }
  findOne(id: string) {
    return this.prisma.product.findUnique({ where: { id } });
  }
  findByService(serviceId: string) {
    return this.prisma.product.findMany({ where: { serviceId } });
  }
  findByHotel(hotelId: string) {
    return this.prisma.product.findMany({ where: { hotelId } });
  }
  async remove(id: string) {
    const item = await this.prisma.product.findUniqueOrThrow({
      where: { id },
      select: { serviceId: true, hotelId: true },
    });
    await catalogWrite(this.prisma, item.serviceId, item.hotelId, async tx => {
      await tx.product.delete({ where: { id } });
    });
  }
}
