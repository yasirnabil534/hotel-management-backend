import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpException,
  NotFoundException,
  Param,
  Post,
  Request,
  Res,
  UseGuards,
} from '@nestjs/common';
import { randomBytes, randomInt } from 'node:crypto';
import { FastifyReply } from 'fastify';
import { PrismaService } from '../prisma/prisma.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { deviceId, digest, guestOrigin, guestState } from './guest-access';

const maxAge = 30 * 86400;

@Controller('guest')
export class GuestController {
  constructor(private db: PrismaService) {}

  private cookie(req: any, reply: FastifyReply, token: string) {
    const secure = guestOrigin(req).startsWith('https:') ? '; Secure' : '';
    reply.header(
      'Set-Cookie',
      `hms_guest=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${token ? maxAge : 0}${secure}`,
    );
  }

  @Post('join')
  @Header('Cache-Control', 'no-store')
  async join(
    @Request() req,
    @Body('roomId') roomId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    guestOrigin(req);
    if (typeof roomId !== 'string' || !/^[a-f0-9]{24}$/i.test(roomId))
      throw new BadRequestException();
    const room = await this.db.room.findUnique({
      where: { id: roomId },
      select: { id: true, hotelId: true, status: true },
    });
    if (!room?.hotelId || room.status === 'unavailable')
      throw new NotFoundException();
    const oldId = deviceId(req);
    const previous =
      oldId && (await this.db.guestDevice.findUnique({ where: { id: oldId } }));
    if (previous && previous.roomId === room.id) {
      const state = await guestState(this.db, oldId);
      if (['active', 'pending', 'paused'].includes(state.status))
        return { status: state.status };
    }
    if (
      await this.db.roomSession.findFirst({
        where: { roomId: room.id, status: 'paused' },
      })
    )
      throw new ConflictException('Room paused');
    const pending = await this.db.guestDevice.count({
      where: {
        roomId: room.id,
        status: 'pending',
        expiresAt: { gt: new Date() },
      },
    });
    if (pending >= 20) throw new HttpException('Too many requests', 429);
    const token = randomBytes(32).toString('hex');
    if (oldId) await this.db.guestDevice.deleteMany({ where: { id: oldId } });
    await this.db.guestDevice.create({
      data: {
        id: digest(token),
        roomId: room.id,
        hotelId: room.hotelId,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        code: String(randomInt(100000, 1000000)),
      },
    });
    this.cookie(req, reply, token);
    return { status: 'pending' };
  }

  @Get('session')
  @Header('Cache-Control', 'no-store')
  session(@Request() req) {
    guestOrigin(req);
    return guestState(this.db, deviceId(req));
  }

  @Post('logout')
  async logout(
    @Request() req,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    guestOrigin(req);
    const id = deviceId(req);
    if (id) await this.db.guestDevice.deleteMany({ where: { id } });
    this.cookie(req, reply, '');
    return { status: 'idle' };
  }

  private async hotelScope(req: any) {
    if (req.user.type !== 'human') throw new ForbiddenException();
    const admin = await this.db.user.findUnique({
      where: { id: req.user.userId },
      select: { type: true, hotelId: true },
    });
    if (admin?.type === 'super-admin') return {};
    if (
      !admin?.hotelId ||
      ![
        'admin',
        'hotel-management',
        'hotel-staff',
        'hotel-admin',
        'management',
      ].includes(admin.type)
    )
      throw new ForbiddenException();
    return { hotelId: admin.hotelId };
  }

  @Get('requests')
  @UseGuards(JwtAuthGuard)
  @Header('Cache-Control', 'no-store')
  async requests(@Request() req) {
    const scope = await this.hotelScope(req);
    if (!scope.hotelId && typeof req.query.hotelId === 'string')
      scope.hotelId = req.query.hotelId;
    const devices = await this.db.guestDevice.findMany({
      where: { ...scope, status: 'pending', expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'asc' },
      take: 100,
      select: { id: true, roomId: true, code: true, createdAt: true },
    });
    const rooms = await this.db.room.findMany({
      where: { id: { in: devices.map(d => d.roomId) } },
      select: { id: true, name: true },
    });
    return devices.map(d => ({
      ...d,
      name: rooms.find(r => r.id === d.roomId)?.name,
    }));
  }

  @Post('requests/:id/:action')
  @UseGuards(JwtAuthGuard)
  async decide(
    @Request() req,
    @Param('id') id: string,
    @Param('action') action: string,
  ) {
    if (!['approve', 'reject'].includes(action))
      throw new BadRequestException();
    const scope = await this.hotelScope(req);
    const approvedBy = req.user.userId;
    return this.db.$transaction(async tx => {
      const device = await tx.guestDevice.findFirst({
        where: {
          id,
          ...scope,
          status: 'pending',
          expiresAt: { gt: new Date() },
        },
      });
      if (!device) throw new NotFoundException('Request no longer pending');
      if (action === 'reject') {
        await tx.guestDevice.update({
          where: { id },
          data: { status: 'rejected' },
        });
        return { status: 'rejected' };
      }
      const { roomId, hotelId } = device;
      const room = await tx.room.findUnique({ where: { id: roomId } });
      if (!room || room.hotelId !== hotelId || room.status === 'unavailable')
        throw new ForbiddenException();
      const current = await tx.roomSession.findFirst({
        where: { roomId, hotelId, status: { in: ['active', 'paused'] } },
        orderBy: { createdAt: 'desc' },
      });
      if (current?.status === 'paused')
        throw new ConflictException('Resume the room first');
      // Touch the room in the transaction to serialize concurrent first approvals and checkout.
      await tx.room.update({
        where: { id: roomId },
        data: { status: 'booked', updatedAt: new Date() },
      });
      const session =
        current ||
        (await tx.roomSession.create({
          data: {
            roomId,
            hotelId,
            createdBy: roomId,
            acceptedBy: approvedBy,
            status: 'active',
            startedAt: new Date(),
          },
        }));
      await tx.guestDevice.update({
        where: { id },
        data: {
          sessionId: session.id,
          approvedBy,
          status: 'active',
          expiresAt: new Date(Date.now() + maxAge * 1000),
        },
      });
      return { status: 'active' };
    });
  }
}
