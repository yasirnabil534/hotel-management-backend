import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma, Checkout } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { OrderGateway } from './order.gateway';
import { money, stayTransaction } from '../room-bookings/stay';

const env = process.env;
export function gatewayReady(hotelId: string) {
  return !!(
    env.SSL_HOTEL_ID === hotelId &&
    env.SSL_STORE_ID &&
    env.SSL_STORE_PASSWORD &&
    env.PAYMENT_API_ORIGIN?.startsWith('https://') &&
    env.GUEST_WEB_ORIGIN
  );
}
function credentials(hotelId: string) {
  if (!gatewayReady(hotelId))
    throw new ServiceUnavailableException('Online payments are not configured');
  return { store_id: env.SSL_STORE_ID, store_passwd: env.SSL_STORE_PASSWORD };
}
const host = () =>
  env.SSL_MODE === 'live'
    ? 'https://securepay.sslcommerz.com'
    : 'https://sandbox.sslcommerz.com';
async function query(
  hotel: string,
  params: Record<string, string>,
  validate = false,
) {
  const path = validate
    ? 'validationserverAPI'
    : 'merchantTransIDvalidationAPI';
  const response = await fetch(
    host() +
      '/validator/api/' +
      path +
      '.php?' +
      new URLSearchParams({
        ...credentials(hotel),
        ...params,
        v: '1',
        format: 'json',
      }),
    { signal: AbortSignal.timeout(8000) },
  );
  if (!response.ok)
    throw new ServiceUnavailableException('Payment verification unavailable');
  return response.json() as Promise<any>;
}
type Item = {
  productId: string;
  name: string;
  quantity: number;
  price: number;
};
type Group = {
  serviceId: string;
  serviceName: string;
  total: number;
  items: Item[];
};
export function split(lines: any[], products: any[]) {
  if (!Array.isArray(lines) || !lines.length || lines.length > 150)
    throw new BadRequestException('Invalid cart');
  const groups = new Map<string, Group>();
  for (const line of lines) {
    const p = products.find(p => p.id === line?.productId);
    if (
      !p?.service?.isActive ||
      !Number.isInteger(line.quantity) ||
      line.quantity < 1 ||
      line.quantity > 999 ||
      p.price < 0 ||
      line.price !== p.price
    )
      throw new BadRequestException('An item changed. Refresh your cart.');
    const group = groups.get(p.serviceId) || {
      serviceId: p.serviceId,
      serviceName: p.service.name || p.service.systemService.name,
      total: 0,
      items: [] as Item[],
    };
    group.items.push({
      productId: p.id,
      name: p.name,
      quantity: line.quantity,
      price: p.price,
    });
    group.total = money(group.total + p.price * line.quantity);
    groups.set(p.serviceId, group);
  }
  return [...groups.values()];
}
export async function adjust(
  tx: Prisma.TransactionClient,
  bookingId: string,
  amount: number,
  method: 'online' | 'room' | 'cash',
) {
  const b = await tx.roomBooking.findUniqueOrThrow({
    where: { id: bookingId, status: 'checked-in' },
  });
  const subtotal = money(b.subtotal + amount),
    total = money(subtotal - b.discount),
    paid = money(b.paid + (method === 'room' ? 0 : amount));
  await tx.roomBooking.update({
    where: { id: bookingId },
    data: {
      subtotal,
      total,
      paid,
      balance: money(total - paid),
      serviceTotal: money(b.serviceTotal + amount),
      onlinePaid: money(b.onlinePaid + (method === 'online' ? amount : 0)),
      cashPaid: money(b.cashPaid + (method === 'cash' ? amount : 0)),
    },
  });
}
async function fulfill(
  tx: Prisma.TransactionClient,
  c: Checkout,
  bankId?: string,
  cash = false,
) {
  const { roomId, hotelId, bookingId, sessionId } = c;
  // Pending cash is collected separately. Post the service and receipt together on collection.
  if (!cash) await adjust(tx, bookingId, c.total, bankId ? 'online' : 'room');
  const state = bankId ? 'paid' : cash ? 'cash due' : 'room bill';
  for (const group of c.groups as unknown as Group[]) {
    const { items, ...info } = group;
    const o = await tx.order.create({
      data: {
        ...info,
        items,
        roomId,
        hotelId,
        bookingId,
        sessionId,
        groupId: c.id,
        placedBy: c.device,
        status: 'pending',
        payment: cash && !group.total ? 'no charge' : state,
      },
    });
    await tx.orderProduct.createMany({
      data: items.map(({ productId, quantity, price }) => ({
        orderId: o.id,
        productId,
        quantity,
        price,
      })),
    });
  }
  if (!bankId && c.state === state) return c;
  return tx.checkout.update({
    where: { id: c.id },
    data: { state, bankId, paymentUrl: null },
  });
}
export async function retryWrite<T>(write: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 6000;
  for (let i = 0; ; i++) {
    try {
      return await write();
    } catch (e) {
      if (!['P2034', 'P2002'].includes(e.code)) throw e;
      // Stagger retries across API instances when many devices touch one stay.
      const delay = Math.min(800, 40 * 2 ** i) * (0.5 + Math.random());
      if (i >= 10 || Date.now() + delay >= deadline)
        throw new ServiceUnavailableException(
          'This stay is busy. Refresh and check the latest status before retrying.',
        );
      await new Promise(r => setTimeout(r, delay));
    }
  }
}

// Service grouping can reorder lines. Compare the submitted price and quantity
// with the original snapshot, even if the menu has since changed.
function sameCart(groups: Group[], lines: Item[]) {
  const signature = (items: Item[]) =>
    items.map(i => JSON.stringify([i.productId, i.quantity, i.price])).sort();
  const original = signature(groups.flatMap(group => group.items));
  const submitted = signature(lines);
  return (
    original.length === submitted.length &&
    original.every((item, index) => item === submitted[index])
  );
}

export async function place(
  db: PrismaService,
  u: any,
  body: any,
  events: OrderGateway,
) {
  const { device, bookingId, hotelId, sessionId, userId: roomId } = u;
  const { requestId, orderProducts: lines, method } = body;
  if (
    !device ||
    !bookingId ||
    !['room', 'cash'].includes(method) ||
    typeof requestId !== 'string' ||
    !/^[-a-zA-Z0-9]{12,80}$/.test(requestId)
  )
    throw new BadRequestException('Invalid checkout');
  if (
    !Array.isArray(lines) ||
    !lines.length ||
    lines.length > 150 ||
    lines.some(i => !/^[a-f0-9]{24}$/.test(i?.productId))
  )
    throw new BadRequestException('Invalid cart');
  const result = await retryWrite(() =>
    db.$transaction(async tx => {
      const old = await tx.checkout.findUnique({
        where: { bookingId_device_requestId: { bookingId, device, requestId } },
      });
      if (old) {
        if (
          !['cash due', 'cash paid', 'cash settled', 'room bill'].includes(
            old.state,
          )
        )
          throw new ConflictException(
            'Check your previous payment with reception',
          );
        if (
          (old.state === 'room bill' ? 'room' : 'cash') !== method ||
          !sameCart(old.groups as unknown as Group[], lines)
        )
          throw new ConflictException(
            'This request already placed a different order. Check Orders before placing another.',
          );
        return { checkout: old, replay: true };
      }
      const stay = await tx.roomSession.findFirst({
        where: { id: sessionId, bookingId, roomId, hotelId, status: 'active' },
      });
      if (
        !stay ||
        !(await tx.guestDevice.count({
          where: {
            id: device,
            status: 'active',
            sessionId,
            expiresAt: { gt: new Date() },
          },
        }))
      )
        throw new ForbiddenException();
      if (method === 'room') {
        const hotel = await tx.hotel.findUniqueOrThrow({
          where: { id: hotelId },
          select: { roomBilling: true },
        });
        if (!hotel.roomBilling)
          throw new BadRequestException('Payment method unavailable');
      }
      const products = await tx.product.findMany({
        where: { hotelId, id: { in: lines.map(l => l.productId) } },
        select: {
          id: true,
          name: true,
          price: true,
          serviceId: true,
          service: {
            select: {
              isActive: true,
              name: true,
              systemService: { select: { name: true } },
            },
          },
        },
      });
      const groups = split(lines, products);
      const total = money(groups.reduce((n, g) => n + g.total, 0));
      // Serialize with checkout even when no charge has been posted yet.
      await tx.roomBooking.update({
        where: { id: bookingId, status: 'checked-in', roomId },
        data: { updatedAt: new Date() },
      });
      const c = await tx.checkout.create({
        data: {
          bookingId,
          device,
          hotelId,
          roomId,
          sessionId,
          requestId,
          groups,
          total,
          state: method === 'cash' ? 'cash due' : 'room bill',
        },
      });
      return { checkout: await fulfill(tx, c, undefined, method === 'cash') };
    }, stayTransaction),
  );
  const c = result.checkout;
  if (!result.replay) events.emitOrderCreated(c);
  return { id: c.id, total: c.total, groups: c.groups, payment: c.state };
}

export async function updateCashGroup(
  tx: Prisma.TransactionClient,
  groupId: string,
) {
  const rows = await tx.order.findMany({
    where: { groupId },
    select: { payment: true },
  });
  const state = rows.some(o => o.payment === 'cash due')
    ? 'cash due'
    : rows.some(o => o.payment === 'cash refund due')
      ? 'cash refund due'
      : rows.every(o => o.payment === 'cash paid')
        ? 'cash paid'
        : 'cash settled';
  await tx.checkout.update({ where: { id: groupId }, data: { state } });
}

export async function recordCash(
  db: PrismaService,
  bookingId: string,
  id: string,
  staffId: string,
  refund: boolean,
) {
  if (typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id))
    throw new BadRequestException('Invalid order');
  return retryWrite(() =>
    db.$transaction(async tx => {
      const order = await tx.order.findFirst({ where: { id, bookingId } });
      const expected = refund ? 'cash refund due' : 'cash due';
      const payment = refund ? 'cash refunded' : 'cash paid';
      if (
        !order ||
        order.payment !== expected ||
        refund !== (order.status === 'cancelled')
      )
        throw new ConflictException(
          'Cash status changed. Review the order before handling cash.',
        );
      await adjust(tx, bookingId, refund ? -order.total : order.total, 'cash');
      await tx.order.update({
        where: { id, payment: expected },
        data: {
          payment,
          ...(refund
            ? { cashRefundedAt: new Date(), cashRefundedBy: staffId }
            : { cashReceivedAt: new Date(), cashReceivedBy: staffId }),
        },
      });
      await updateCashGroup(tx, order.groupId);
      return { id, hotelId: order.hotelId, state: payment };
    }),
  );
}

// Reconcile pre-existing gateway transactions only. New checkouts never initiate online payments.
export async function refreshPayment(
  db: PrismaService,
  bookingId: string | undefined,
  id: string,
  validation?: string,
  events?: OrderGateway,
) {
  if (typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id))
    throw new BadRequestException();
  const c = await db.checkout.findFirstOrThrow({ where: { id, bookingId } });
  if (!['waiting', 'starting'].includes(c.state)) return { state: c.state };
  if (!validation) {
    const check = await query(c.hotelId, { tran_id: c.id });
    const entry = check.element?.find(
      (e: any) => e.tran_id === id && ['VALID', 'VALIDATED'].includes(e.status),
    );
    if (!entry) {
      const failed =
        check.element?.length &&
        check.element.every(
          (e: any) =>
            e.tran_id === id &&
            ['FAILED', 'CANCELLED', 'EXPIRED'].includes(e.status),
        );
      if (
        failed ||
        (c.state === 'starting' && Date.now() - +c.createdAt > 600000)
      ) {
        await db.checkout.updateMany({
          where: { id, state: c.state },
          data: { state: 'failed', paymentUrl: null },
        });
        return { state: 'failed' };
      }
      return { state: 'waiting' };
    }
    validation = entry.val_id;
  }
  if (!validation) throw new BadRequestException();
  const v = await query(c.hotelId, { val_id: validation }, true);
  if (
    v.tran_id !== id ||
    !v.bank_tran_id ||
    !['VALID', 'VALIDATED'].includes(v.status) ||
    Number(v.amount) !== c.total ||
    v.currency !== 'BDT' ||
    String(v.risk_level) !== '0'
  )
    throw new BadRequestException('Payment needs verification');
  const result = await retryWrite(() =>
    db.$transaction(async tx => {
      const current = await tx.checkout.findUniqueOrThrow({ where: { id } });
      if (current.state === 'paid') return { state: 'paid' };
      if (current.state !== 'waiting')
        throw new ConflictException('Check transaction');
      await fulfill(tx, current, v.bank_tran_id);
      return { state: 'paid', created: true };
    }),
  );
  if (result.created) events?.emitOrderCreated(c);
  return { state: result.state };
}
export async function refreshRefund(
  db: PrismaService,
  bookingId: string,
  id: string,
) {
  const order = await db.order.findFirstOrThrow({
    where: { id, bookingId, payment: 'refund pending' },
  });
  const c = await db.checkout.findUniqueOrThrow({
    where: { id: order.groupId },
  });
  const res = await query(
    c.hotelId,
    order.refundRef
      ? { refund_ref_id: order.refundRef }
      : {
          bank_tran_id: c.bankId,
          refund_trans_id: id,
          refund_amount: order.total.toFixed(2),
          refund_remarks: 'Cancelled service',
        },
  );
  if (res.status === 'refunded') {
    await db.order.updateMany({
      where: { id, payment: 'refund pending' },
      data: { payment: 'refunded' },
    });
  } else if (res.refund_ref_id) {
    await db.order.update({
      where: { id },
      data: { refundRef: res.refund_ref_id },
    });
  } else throw new ConflictException('Review refund in gateway');
  return { state: res.status };
}
