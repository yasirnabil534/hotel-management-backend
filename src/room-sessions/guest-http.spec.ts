import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { ValidationPipe } from '@nestjs/common';
import { AppModule } from '../app.module';
import { PrismaService } from '../prisma/prisma.service';

it('accepts the installed APK login and order tracking contract alongside browser sessions', async () => {
  const room = {
    id: 'a'.repeat(24),
    roomCode: 'legacy-room-code',
    hotelId: 'b'.repeat(24),
    name: 'Suite 1',
    password: 'unused',
  };
  const stay = {
    id: 'c'.repeat(24),
    roomId: room.id,
    hotelId: room.hotelId,
    startedAt: new Date(),
    status: 'active',
  };
  const product = { id: 'd'.repeat(24), price: 100 };
  const db = {
    product: { findMany: async () => [product] },
    $transaction: async callback => callback(db),
    orderProduct: { createMany: jest.fn() },
    room: { findUnique: jest.fn(async () => room) },
    roomSession: {
      findMany: async () => [stay],
      findFirst: async () => stay,
      findUnique: async () => stay,
    },
    order: {
      findMany: jest.fn(async () => []),
      create: jest.fn(async () => ({ id: 'order' })),
      findUnique: async () => ({
        id: 'order',
        hotelId: room.hotelId,
        roomId: room.id,
      }),
    },
    guestDevice: {
      findUnique: async () => ({
        roomId: room.id,
        hotelId: room.hotelId,
        status: 'active',
        expiresAt: new Date(Date.now() + 60000),
        sessionId: stay.id,
      }),
    },
  };
  const oldSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'local-test-only';
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue(db)
    .compile();
  const app = module.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter(),
  );
  try {
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: false }),
    );
    await app.init();
    const login = await app.inject({
      method: 'POST',
      url: '/auth/login/room',
      payload: { roomCode: room.roomCode },
    });
    expect([200, 201]).toContain(login.statusCode);
    const { data } = login.json();
    expect(data.room.roomCode).toBe(room.roomCode);
    expect(data.refresh_token).toBeTruthy();
    const headers = { authorization: 'Bearer ' + data.access_token };
    const sessions = await app.inject({
      method: 'GET',
      url: '/room-sessions?roomId=' + room.id + '&status=active&limit=1',
      headers,
    });
    expect(sessions.json().data[0].id).toBe(stay.id);
    const result = await app.inject({
      method: 'GET',
      url: '/orders/tracking/me',
      headers,
    });
    expect(result.statusCode).toBe(200);
    expect(db.order.findMany.mock.calls[0]).toMatchObject([
      { where: { roomId: room.id, createdAt: { gte: stay.startedAt } } },
    ]);
    const denied = await app.inject({
      method: 'GET',
      url: '/guest/requests',
      headers,
    });
    expect(denied.statusCode).toBe(404);
    const unauthenticated = await app.inject({
      method: 'GET',
      url: '/orders/tracking/me',
      headers: {
        origin: process.env.GUEST_WEB_ORIGIN || 'http://localhost:8081',
        'x-guest-web': '1',
      },
    });
    expect(unauthenticated.statusCode).toBe(401);
    const web = {
      origin: process.env.GUEST_WEB_ORIGIN || 'http://localhost:8081',
      'x-guest-web': '1',
      cookie: 'hms_guest=' + 'a'.repeat(64),
    };
    for (const auth of [web, headers]) {
      const placed = await app.inject({
        method: 'POST',
        url: '/orders',
        headers: auth,
        payload: {
          roomId: room.id,
          hotelId: room.hotelId,
          orderProducts: [{ productId: product.id, quantity: 2, price: 100 }],
        },
      });
      expect(placed.statusCode).toBe(auth===web?401:201);
    }
    expect(db.order.create).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
    if (oldSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = oldSecret;
  }
}, 30000);
