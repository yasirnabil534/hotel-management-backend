import {
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';

import { createHash } from 'node:crypto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PrismaService } from '../prisma/prisma.service';

export function configuredOrigin() {
  const configured = process.env.GUEST_WEB_ORIGIN?.trim();
  if (configured) return configured.replace(/\/+$/, '');
  if (process.env.VERCEL_ENV === 'production') {
    // Only the existing production project has a known guest deployment.
    if (
      process.env.VERCEL_PROJECT_PRODUCTION_URL === 'project-kudd7.vercel.app'
    )
      return 'https://hms-guest-web-five.vercel.app';
    throw new ForbiddenException('Guest origin is not configured');
  }
  return 'http://localhost:8081';
}

export function guestOrigin(req: any) {
  const origin = configuredOrigin();
  let source = req.headers.origin;
  // Same-origin browser GETs typically omit Origin. Never substitute a
  // referrer for an explicit Origin or for a request that changes state.
  if (source === undefined && req.method === 'GET' && req.headers.referer) {
    try {
      source = new URL(req.headers.referer).origin;
    } catch {
      throw new ForbiddenException('Invalid guest origin');
    }
  }
  if (req.headers['x-guest-web'] !== '1' || !origin || source !== origin)
    throw new ForbiddenException('Invalid guest origin');
  return origin;
}

export function digest(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

export function deviceId(req: any) {
  const cookie = /(?:^|;\s*)hms_guest=([0-9a-f]{64})(?:;|$)/.exec(
    req.headers.cookie || '',
  );
  return cookie ? digest(cookie[1]) : null;
}

export async function guestState(db: PrismaService, id: string | null) {
  if (!id) return { status: 'idle' };
  const device = await db.guestDevice.findUnique({ where: { id } });
  if (!device || device.expiresAt <= new Date()) return { status: 'expired' };
  if (device.status !== 'active' || !device.sessionId)
    return { status: 'ended' };
  const [room, session] = await Promise.all([
    db.room.findUnique({
      where: { id: device.roomId },
      select: { id: true, name: true, category: true, hotelId: true },
    }),
    db.roomSession.findUnique({ where: { id: device.sessionId } }),
  ]);
  if (!room || room.hotelId !== device.hotelId) return { status: 'ended' };
  if (
    !session ||
    session.roomId !== room.id ||
    session.hotelId !== room.hotelId ||
    !session.startedAt
  )
    return { status: 'ended' };
  if (session.status !== 'active')
    return { status: session.status === 'paused' ? 'paused' : 'ended' };
  if (!session.bookingId) return { status: 'ended' };
  const [booking, hotel] = await Promise.all([
    db.roomBooking.findUnique({
      where: { id: session.bookingId },
      select: { roomId: true, status: true },
    }),
    db.hotel.findUnique({
      where: { id: room.hotelId },
      select: { roomBilling:true },
    }),
  ]);
  if (
    !hotel ||
    !booking ||
    booking.roomId !== room.id ||
    booking.status !== 'checked-in'
  )
    return { status: 'ended' };
  return {
    bookingId: session.bookingId,
    roomBilling: hotel.roomBilling,
    cashPay:true,
    status: 'active',
    room: { ...room, type: 'room' },
    sessionId: session.id,
    startedAt: session.startedAt,
  };
}

// Only explicitly selected guest endpoints accept a device cookie. Other routes still require a JWT.
@Injectable()
export class GuestOrJwtGuard extends JwtAuthGuard {
  constructor(private db: PrismaService) {
    super();
  }
  canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    if (!req.headers['x-guest-web']) return super.canActivate(ctx);
    return this.authorize(req);
  }
  async authorize(req: any) {
    guestOrigin(req);
    const state = await guestState(this.db, deviceId(req));
    if (state.status !== 'active' || !state.room)
      throw new UnauthorizedException('Scan the active booking QR');
    if (
      req.headers['x-guest-stay'] &&
      req.headers['x-guest-stay'] !== state.sessionId
    )
      throw new UnauthorizedException('Room changed');
    req.user = {
      type: 'room',
      role: 'room',
      userId: state.room.id,
      hotelId: state.room.hotelId,
      sessionId: state.sessionId,
      device: deviceId(req),
      bookingId: state.bookingId,
      startedAt: state.startedAt,
    };
    return true;
  }
}
