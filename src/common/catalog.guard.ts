import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { PrismaService } from '../prisma/prisma.service';
import { objectId } from './catalog';

@Injectable()
export class CatalogGuard implements CanActivate {
  constructor(private db: PrismaService) {}
  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    const { userId, type } = req.user;
    const actor =
      type === 'room' && req.user.device && req.user.hotelId
        ? { type: 'room', hotelId: req.user.hotelId }
        : type === 'room'
        ? await this.db.room
            .findUnique({ where: { id: userId }, select: { hotelId: true } })
            .then(room => room && { ...room, type: 'room' })
        : await this.db.user.findUnique({
            where: { id: userId },
            select: { hotelId: true, type: true },
          });
    if (!actor) throw new ForbiddenException();
    const global = actor.type === 'super-admin';
    const writing = !['GET', 'HEAD'].includes(req.method);
    if (
      writing &&
      ![
        'super-admin',
        'admin',
        'hotel-admin',
        'management',
        'hotel-management',
      ].includes(actor.type)
    )
      throw new ForbiddenException();
    const check = (hotelId: string) => {
      if (!global && (!actor.hotelId || actor.hotelId !== hotelId))
        throw new ForbiddenException();
    };
    if (!global && !actor.hotelId) throw new ForbiddenException();
    for (const id of [
      req.params.hotelId,
      req.query.hotelId,
      req.body?.hotelId,
    ]) {
      if (id !== undefined) check(objectId(id));
    }
    if (req.params.id) {
      const where = { id: objectId(req.params.id) };
      const select = { hotelId: true, serviceId: true };
      const item =
        Reflect.getMetadata(PATH_METADATA, ctx.getClass()) === '/categories'
          ? await this.db.category.findUnique({ where, select })
          : await this.db.product.findUnique({ where, select });
      if (!item) throw new NotFoundException();
      check(item.hotelId);
    }
    const serviceId =
      req.params.serviceId ?? req.query.serviceId ?? req.body?.serviceId;
    if (serviceId !== undefined) {
      const service = await this.db.systemService.findUnique({
        where: { id: objectId(serviceId) },
        select: { hotelId: true },
      });
      if (!service) throw new NotFoundException('Service not found');
      check(service.hotelId);
      if (req.body?.hotelId && req.body.hotelId !== service.hotelId)
        throw new ForbiddenException();
    }
    if (!global) req.query.hotelId = actor.hotelId;
    return true;
  }
}
