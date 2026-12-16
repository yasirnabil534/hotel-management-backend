import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, PrismaClient, SystemService } from '@prisma/client';
import { randomUUID } from 'node:crypto';

export function objectId(id: unknown): string {
  if (typeof id !== 'string' || !/^[a-f0-9]{24}$/i.test(id))
    throw new BadRequestException('Invalid catalog ID');
  return id.toLowerCase();
}

export function label(name: string) {
  if (typeof name !== 'string') throw new BadRequestException('Invalid name');
  const display = name.trim().replace(/\s+/gu, ' ');
  if (!display) throw new BadRequestException('A name is required');
  return { name: display, normalizedName: display.toLowerCase() };
}

export function paging(query: Record<string, unknown>) {
  const page = Number(query.page ?? 1);
  const limit = Number(query.limit ?? 10);
  const skip = (page - 1) * limit;
  if (
    ![page, limit, skip].every(Number.isSafeInteger) ||
    page < 1 ||
    limit < 1 ||
    limit > 10000 ||
    skip > 2147483647
  )
    throw new BadRequestException('Invalid pagination');
  return { page, limit, skip };
}

// MongoDB snapshot reads alone do not prevent simultaneous assignment and
// deletion. All catalog mutations for a service touch the same document first.
export async function catalogWrite<T>(
  db: PrismaClient,
  serviceId: string,
  hotelId: string,
  run: (
    tx: Prisma.TransactionClient,
    service: Pick<SystemService, 'id' | 'hotelId' | 'sharedMenu'>,
  ) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(
        async tx => {
          const service = await tx.systemService.update({
            where: { id: objectId(serviceId), hotelId: objectId(hotelId) },
            data: { catalogRevision: randomUUID() },
            select: { id: true, hotelId: true, sharedMenu: true },
          });
          return run(tx, service);
        },
        { timeout: 30000 },
      );
    } catch (e) {
      if (e.code === 'P2025')
        throw new NotFoundException('Catalog record not found');
      if (e.code !== 'P2034') throw e;
      if (attempt >= 3)
        throw new ConflictException('Menu changed. Refresh and retry.');
    }
  }
}

export const visibleCategories: Prisma.CategoryWhereInput = {
  OR: [
    { kind: { isSet: false } },
    { kind: null },
    { kind: { in: ['MAIN', 'SUB'] } },
  ],
};

export function checkKind(kind?: string) {
  if (kind !== undefined && kind !== 'MAIN' && kind !== 'SUB')
    throw new BadRequestException('Invalid category kind');
}
