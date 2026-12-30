import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Header,
  NotFoundException,
  Param,
  Post,
  Request,
  Res,
  UseGuards,
} from '@nestjs/common';
import { OrderGateway } from '../orders/order.gateway';
import { activate, closed, qr, staff, stayTransaction } from '../room-bookings/stay';
import {
  retryWrite,
  recordCash,
  refreshPayment,
  refreshRefund,
} from '../orders/checkout';
import { randomBytes } from 'node:crypto';
import { FastifyReply } from 'fastify';
import { PrismaService } from '../prisma/prisma.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import {
  deviceId,
  digest,
  guestOrigin,
  guestState,
  configuredOrigin,
  GuestOrJwtGuard,
} from './guest-access';

const maxAge = 30 * 86400;

@Controller('guest')
export class GuestController {
  constructor(
    private db: PrismaService,
    private events: OrderGateway,
  ) {}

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
    @Body('token') key: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    guestOrigin(req);
    if (
      typeof key !== 'string' ||
      !/^[a-f0-9]{24}\.[a-zA-Z0-9_-]{43}$/.test(key)
    )
      throw new BadRequestException();
    const token = randomBytes(32).toString('hex');
    const prior = deviceId(req);
    const reuse = await retryWrite(() =>
      this.db.$transaction(async tx => {
        const booking = await tx.roomBooking.findUnique({
          where: { id: key.slice(0, 24) },
        });
        if (!booking || qr(booking) !== key || booking.status !== 'checked-in')
          throw new NotFoundException('Inactive booking');
        const session = await activate(tx, booking);
        if (session.status !== 'active')
          throw new ConflictException('Access suspended');
        const old =
          prior && (await tx.guestDevice.findUnique({ where: { id: prior } }));
        if (
          old &&
          old.status === 'active' &&
          old.sessionId === session.id &&
          old.expiresAt > new Date()
        )
          return true;
        await tx.roomSession.update({
          where: { id: session.id },
          data: { updatedAt: new Date() },
        });
        if (old) await tx.guestDevice.delete({ where: { id: prior } });
        await tx.guestDevice.create({
          data: {
            id: digest(token),
            sessionId: session.id,
            roomId: session.roomId,
            hotelId: session.hotelId,
            code: '',
            status: 'active',
            expiresAt: new Date(Date.now() + maxAge * 1000),
          },
        });
        return false;
      }, stayTransaction),
    );
    if (!reuse) this.cookie(req, reply, token);
    return { status: 'active' };
  }

  @Get('session')
  @Header('Cache-Control', 'no-store')
  session(@Request() req) {
    guestOrigin(req);
    return guestState(this.db, deviceId(req));
  }

  // Only fetch the photo on demand. Scope every lookup to the active stay.
  @Get('media/:kind/:id')
  @UseGuards(GuestOrJwtGuard)
  @Header('Cache-Control', 'private, no-store')
  async media(@Request() req, @Param('kind') kind: string, @Param('id') id: string) {
    const { hotelId, device, sessionId } = req.user;
    if (!device || !hotelId || req.headers['x-guest-stay'] !== sessionId)
      throw new ForbiddenException();
    if (!/^[a-f0-9]{24}$/.test(id)) throw new BadRequestException();
    const where = { id, hotelId };
    if (kind === 'service') {
      const service = await this.db.systemService.findFirst({
        where: { ...where, isActive: true },
        select: { image: true },
      });
      return { src: service?.image ?? null };
    }
    if (kind !== 'product' && kind !== 'category') throw new NotFoundException();
    const select = { images: true };
    const item = kind === 'product'
      ? await this.db.product.findFirst({ where, select })
      : await this.db.category.findFirst({ where, select });
    return { src: item?.images[0] ?? null };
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

  @Post('payment/:target')
  async callback(
    @Param('target') target: string,
    @Body() payload: any,
    @Res() reply: FastifyReply,
  ) {
    if (!['ipn', 'return'].includes(target)) throw new BadRequestException();
    let state = 'unverified';
    try {
      state = (
        await refreshPayment(
          this.db,
          undefined,
          payload.tran_id,
          payload.val_id,
          this.events,
        )
      ).state;
    } catch (err) {
      if (target === 'ipn') throw err;
    }
    if (target === 'ipn') return reply.send({ state });
    return reply
      .code(303)
      .header(
        'Location',
        process.env.GUEST_WEB_ORIGIN +
          '/profile?payment=' +
          encodeURIComponent(state),
      )
      .send();
  }
  @Get('bill')
  @Header('Cache-Control', 'no-store')
  async bill(@Request() req) {
    guestOrigin(req);
    const device = deviceId(req);
    const state = await guestState(this.db, device);
    if (
      !state.bookingId ||
      state.status !== 'active' ||
      req.headers['x-guest-stay'] !== state.sessionId
    )
      throw new ForbiddenException();
    return this.summary(state.bookingId, device);
  }
  async summary(bookingId: string, device?: string) {
    const [bill, orders, pending] = await Promise.all([
      this.db.roomBooking.findUnique({
        where: { id: bookingId },
        select: {
          roomSubtotal: true,
          mealSubtotal: true,
          serviceTotal: true,
          onlinePaid: true,
          cashPaid: true,
          discount: true,
          paid: true,
          total: true,
          balance: true,
        },
      }),
      this.db.order.findMany({
        where: { bookingId },
        select: {
          id: true,
          groupId: true,
          serviceName: true,
          total: true,
          payment: true,
          status: true,
          items: true,
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.db.checkout.findMany({
        where: { bookingId, device, state: { in: ['starting', 'waiting'] } },
        select: { id: true, total: true, paymentUrl: !!device },
      }),
    ]);
    return { bill, orders, pending };
  }
  @UseGuards(JwtAuthGuard)
  @Get('bookings/:id')
  @Header('Cache-Control', 'no-store')
  async overview(@Request() req, @Param('id') id: string) {
    const b = await this.authorized(req, id);
    const [access, hotel, summary] = await Promise.all([
      this.db.roomSession.findFirst({
        where: { bookingId: id },
        select: { id: true, status: true },
      }).then(async stay => ({
        status: stay?.status || b.status,
        devices: stay ? await this.db.guestDevice.count({
          where: { sessionId: stay.id, status: 'active', expiresAt: { gt: new Date() } },
        }) : 0,
      })),
      this.db.hotel.findUniqueOrThrow({
        where: { id: b.room.hotelId },
        select: { name: true, hotelDetails: { select: { logo: true } } },
      }),
      this.summary(id),
    ]);
    return {
      ...summary,
      guestOrigin: configuredOrigin(),
      token: closed.includes(b.status) ? null : qr(b),
      access: access.status,
      devices: access.devices,
      hotel: hotel.name,
      logo: hotel.hotelDetails?.logo,
    };
  }
  async authorized(req: any, id: string) {
    const hotelId = await staff(this.db, req.user);
    const b = await this.db.roomBooking.findUnique({
      where: { id },
      include: { room: true },
    });
    if (!b || (hotelId && b.room.hotelId !== hotelId))
      throw new ForbiddenException();
    return b;
  }
  @UseGuards(JwtAuthGuard)
  @Post('bookings/:id/:action')
  async control(
    @Request() req,
    @Param('id') id: string,
    @Param('action') action: string,
    @Body('reference') reference?: string,
  ) {
    const b = await this.authorized(req, id);
    if (closed.includes(b.status))
      throw new BadRequestException('Booking closed');
    if (action === 'collect-cash' || action === 'refund-cash') {
      const receipt = await recordCash(
        this.db,
        id,
        reference,
        req.user.userId,
        action === 'refund-cash',
      );
      this.events.emitOrderStatusUpdate(receipt);
      return { state: receipt.state };
    }
    if (action === 'verify' && reference)
      return refreshPayment(this.db, id, reference, undefined, this.events);
    if (action === 'refund' && reference)
      return refreshRefund(this.db, id, reference);
    if (!['rotate', 'pause', 'resume'].includes(action))
      throw new BadRequestException();
    await this.db.$transaction(async tx => {
      const rotate = action === 'rotate';
      await tx.roomBooking.update({
        where: { id, updatedAt: b.updatedAt },
        data: {
          updatedAt: new Date(),
          qrVersion: rotate ? randomBytes(16).toString('hex') : undefined,
        },
      });
      if (rotate) {
        await tx.roomSession.updateMany({
          where: { bookingId: id },
          data: { updatedAt: new Date() },
        });
        await tx.guestDevice.updateMany({
          where: { roomId: b.roomId, status: 'active' },
          data: { status: 'ended' },
        });
      } else {
        if (b.status !== 'checked-in') throw new BadRequestException();
        await activate(tx, b);
        await tx.roomSession.updateMany({
          where: { bookingId: id, status: { in: ['active', 'paused'] } },
          data: { status: action === 'pause' ? 'paused' : 'active' },
        });
      }
    });
    return { ok: true };
  }
  @UseGuards(JwtAuthGuard)
  @Get('settings/:id')
  async settings(@Request() req, @Param('id') id: string) {
    const hotel = await staff(this.db, req.user, true);
    if (hotel && hotel !== id) throw new ForbiddenException();
    return this.db.hotel.findUniqueOrThrow({
      where: { id },
      select: { roomBilling: true },
    });
  }
  @UseGuards(JwtAuthGuard)
  @Post('settings/:id')
  async configure(@Request() req, @Param('id') id: string, @Body() body: any) {
    await this.settings(req, id);
    if (typeof body.roomBilling !== 'boolean')
      throw new BadRequestException('Choose room billing availability');
    await this.db.hotel.update({
      where: { id },
      data: { roomBilling: body.roomBilling, onlinePay: false },
    });
    return { ok: true };
  }
}
