import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { catalogWrite, label, objectId } from '../common/catalog';

async function plan(
  db: Prisma.TransactionClient,
  serviceId: string,
  hotelId: string,
) {
  const categories = await db.category.findMany({
    where: { serviceId },
    select: { id: true, name: true, parentId: true, hotelId: true, kind: true },
    orderBy: { id: 'asc' },
  });
  const byId = new Map(categories.map(c => [c.id, c]));
  const products = await db.product.findMany({
    where: { OR: [{ serviceId }, { categoryId: { in: [...byId.keys()] } }] },
    select: {
      id: true,
      serviceId: true,
      hotelId: true,
      categoryId: true,
      subcategoryIds: true,
    },
    orderBy: { id: 'asc' },
  });
  const children = categories.filter(c => c.parentId);
  if (
    categories.some(
      c =>
        c.hotelId !== hotelId ||
        c.kind ||
        (c.parentId &&
          (!byId.has(c.parentId) || byId.get(c.parentId).parentId)),
    ) ||
    products.some(
      p =>
        p.hotelId !== hotelId ||
        p.serviceId !== serviceId ||
        !byId.has(p.categoryId) ||
        p.subcategoryIds.length,
    )
  )
    throw new ConflictException(
      'Resolve inconsistent service, hotel or category links before enabling this menu.',
    );
  const groups = new Map<
    string,
    { name: string; parents: string[]; ids: string[] }
  >();
  for (const child of children) {
    const { name, normalizedName } = label(child.name);
    const group = groups.get(normalizedName) ?? { name, parents: [], ids: [] };
    group.parents.push(byId.get(child.parentId).name);
    group.ids.push(child.id);
    groups.set(normalizedName, group);
  }
  return {
    revision: createHash('sha256')
      .update(JSON.stringify([serviceId, hotelId, categories, products]))
      .digest('hex'),
    productCount: products.length,
    mainCount: categories.length - children.length,
    groups: [...groups.values()],
  };
}

@Injectable()
export class MenuMigration {
  constructor(private db: PrismaService) {}
  async preview(id: string) {
    const service = await this.db.systemService.findUnique({
      where: { id: objectId(id) },
    });
    if (!service) throw new NotFoundException();
    if (service.sharedMenu) throw new ConflictException('Already enabled');
    return plan(this.db, id, service.hotelId);
  }
  async enable(id: string, revision: string) {
    const service = await this.db.systemService.findUnique({
      where: { id: objectId(id) },
    });
    if (!service) throw new NotFoundException();
    return catalogWrite(this.db, id, service.hotelId, async (tx, current) => {
      if (current.sharedMenu) return { sharedMenu: true };
      const preview = await plan(tx, id, current.hotelId);
      if (!revision || revision !== preview.revision)
        throw new ConflictException('The menu changed. Preview it again.');
      const scope = { hotelId: current.hotelId, serviceId: id };
      await tx.category.updateMany({
        where: {
          ...scope,
          OR: [{ parentId: null }, { parentId: { isSet: false } }],
        },
        data: { kind: 'MAIN' },
      });
      for (const group of preview.groups) {
        const shared = await tx.category.create({
          data: { ...scope, kind: 'SUB', ...label(group.name) },
        });
        for (const childId of group.ids) {
          const child = await tx.category.update({
            where: { id: childId },
            data: { kind: 'LEGACY', sharedId: shared.id },
            select: { parentId: true },
          });
          // Retain the old path so older clients still resolve child links.
          await tx.product.updateMany({
            where: { ...scope, categoryId: childId },
            data: { categoryId: child.parentId, subcategoryIds: [shared.id] },
          });
        }
      }
      await tx.systemService.update({
        where: { id },
        data: { sharedMenu: true },
      });
      return { sharedMenu: true };
    });
  }
}
