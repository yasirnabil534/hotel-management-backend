import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { Prisma, RoomBooking } from '@prisma/client';

export const closed = ['cancelled', 'checked-out'];
export const openStatuses = ['pending', 'received', 'in_progress'];
// Hosted MongoDB transactions include several sequential network round trips.
// Keep a finite deadline below the guest request timeout.
export const stayTransaction = { timeout: 12_000 };
export const money = (n: number) => Math.round(n * 100) / 100;
export function qr(b: Pick<RoomBooking, 'id' | 'qrVersion'>) {
  const signature = createHmac(
    'sha256',
    process.env.GUEST_QR_SECRET || process.env.JWT_SECRET,
  )
    .update('booking:' + b.id + ':' + (b.qrVersion || '1'))
    .digest('base64url');
  return b.id + '.' + signature;
}
export async function staff(
  db: Prisma.TransactionClient,
  user: any,
  admin = false,
) {
  if (user?.type !== 'human') throw new ForbiddenException();
  const a = await db.user.findUnique({
    where: { id: user.userId },
    select: { type: true, hotelId: true },
  });
  if (a?.type === 'super-admin') return null;
  if (
    !a?.hotelId ||
    ![
      'admin',
      'hotel-admin',
      'hotel-management',
      'management',
      ...(admin ? [] : ['hotel-staff']),
    ].includes(a.type)
  )
    throw new ForbiddenException();
  return a.hotelId;
}
export async function activate(tx: Prisma.TransactionClient, b: RoomBooking) {
  const current = await tx.roomSession.findFirst({
    where: { roomId: b.roomId, status: { in: ['active', 'paused'] } },
  });
  if (current?.bookingId === b.id) return current;
  if (current)
    throw new ConflictException('Resolve the previous room session first');
  const room = await tx.room.update({
    where: { id: b.roomId },
    data: { status: 'booked', updatedAt: new Date() },
  });
  return tx.roomSession.create({
    data: {
      hotelId: room.hotelId,
      roomId: b.roomId,
      bookingId: b.id,
      createdBy: b.roomId,
      status: 'active',
      startedAt: new Date(),
    },
  });
}
export async function assertClose(
  tx: Prisma.TransactionClient,
  b: RoomBooking,
  status: string,
) {
  const blockers = await tx.order.findMany({
    where: {
      OR: [
        {
          roomId: b.roomId,
          status: { in: openStatuses },
          OR: [
            { bookingId: b.id },
            { bookingId: null },
            { bookingId: { isSet: false } },
          ],
        },
        {
          bookingId: b.id,
          payment: { in: ['refund pending', 'cash due', 'cash refund due'] },
        },
      ],
    },
    select: { id: true, serviceName: true, status: true, payment: true },
  });
  const pending = blockers.filter(order => openStatuses.includes(order.status));
  if (pending.length)
    throw new ConflictException(
      'Resolve these orders before checkout: ' +
        pending
          .map(
            o =>
              (o.serviceName || 'Order') +
              ' #' +
              o.id.slice(-6) +
              ' (' +
              o.status +
              ')',
          )
          .join(', '),
    );
  if (
    await tx.checkout.count({
      where: { bookingId: b.id, state: { in: ['starting', 'waiting'] } },
    })
  )
    throw new ConflictException('Verify pending online payments first');
  if (blockers.some(order => order.payment === 'refund pending'))
    throw new ConflictException('Resolve outstanding refunds first');
  if (blockers.length)
    throw new ConflictException('Confirm outstanding cash collections or refunds first');
  if (status === 'cancelled' && (b.paid || b.serviceTotal))
    throw new BadRequestException(
      'Settle charges and payments before cancelling this booking',
    );
  if (status === 'checked-out' && money(b.balance) !== 0)
    throw new ConflictException(
      'Settle the balance of BDT ' + money(b.balance) + ' before checkout',
    );
}
