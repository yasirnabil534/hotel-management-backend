import { qr } from '../room-bookings/stay';
import { GuestController } from './guest.controller';
import { GuestOrJwtGuard, deviceId, guestOrigin } from './guest-access';
import { RoomBookingService } from '../room-bookings/room-booking.service';

describe('browser room access', () => {
  const room = { id: 'a'.repeat(24), hotelId: 'hotel', name: 'Suite 1' };
  const booking = {
    id: 'b'.repeat(24),
    qrVersion: null,
    roomId: room.id,
    status: 'checked-in',
    balance: 0,
  };
  const admin = { user: { type: 'human', userId: 'reception' }, query: {} };
  const phone = () => ({
    headers: {
      origin: 'https://guest.example.org',
      'x-guest-web': '1',
      cookie: '',
    },
  });
  const devices = new Map();
  let stay, db, controller: GuestController, guard: GuestOrJwtGuard;
  const original = process.env.GUEST_WEB_ORIGIN;

  beforeEach(() => {
    process.env.GUEST_WEB_ORIGIN = 'https://guest.example.org';
    devices.clear();
    process.env.GUEST_QR_SECRET = 'test';
    stay = null;
    booking.status = 'checked-in';
    booking.qrVersion = null;
    db = {
      $transaction: callback => callback(db),
      room: { findUnique: async () => room, update: async () => room },
      user: {
        findUnique: async ({ where }) => ({
          type: 'hotel-management',
          hotelId: where.id === 'reception' ? 'hotel' : 'other',
        }),
      },
      guestDevice: {
        findUnique: async ({ where }) => devices.get(where.id),
        findFirst: async ({ where }) => {
          const d = devices.get(where.id);
          return d &&
            d.status === where.status &&
            d.hotelId === where.hotelId &&
            d.expiresAt > where.expiresAt.gt
            ? d
            : null;
        },
        count: async () => devices.size,
        create: async ({ data }) => devices.set(data.id, { ...data }),
        update: async ({ where, data }) =>
          Object.assign(devices.get(where.id), data),
        updateMany: async ({ data }) =>
          devices.forEach(d => Object.assign(d, data)),
        deleteMany: async ({ where }) => devices.delete(where.id),
      },
      roomSession: {
        findUnique: async ({ where }) => (stay?.id === where.id ? stay : null),
        findFirst: async ({ where }) =>
          typeof where.status === 'string' && stay?.status !== where.status
            ? null
            : stay,
        update: jest.fn(),
        create: jest.fn(async ({ data }) => (stay = { ...data, id: 'stay' })),
        updateMany: async ({ data }) => Object.assign(stay, data),
      },
      roomBooking: { findUnique: async () => booking, update: jest.fn() },
      hotel: { findUnique: async () => ({ roomBilling: true }) },
      order: { findMany: async () => [], count: async () => 0 },
      checkout: { count: async () => 0 },
    };
    controller = new GuestController(db, null);
    guard = new GuestOrJwtGuard(db);
  });
  afterAll(() => {
    if (original === undefined) delete process.env.GUEST_WEB_ORIGIN;
    else process.env.GUEST_WEB_ORIGIN = original;
  });
  async function request(req) {
    const response = {
      header: (_key, value) => {
        expect(value).toContain('HttpOnly; SameSite=Strict');
        expect(value).toContain('Secure');
        req.headers.cookie = value.split(';')[0];
      },
    };
    await controller.join(req, qr(booking), response as any);
    return deviceId(req);
  }
  it('checks the exact site when a proxied GET omits Origin', () => {
    process.env.GUEST_WEB_ORIGIN = ' https://guest.example.org/ ';
    const headers = {
      'x-guest-web': '1',
      referer: 'https://guest.example.org/join',
    };
    expect(guestOrigin({ method: 'GET', headers })).toBe(
      'https://guest.example.org',
    );
    for (const method of ['POST', 'PATCH', 'DELETE']) {
      expect(() => guestOrigin({ method, headers })).toThrow();
    }
    for (const invalid of [
      { referer: 'https://guest.example.org.other.test/' },
      { referer: undefined },
      { origin: 'https://other.example.org' },
      { origin: 'null' },
      { 'x-guest-web': undefined },
    ]) {
      expect(() =>
        guestOrigin({ method: 'GET', headers: { ...headers, ...invalid } }),
      ).toThrow();
    }
  });

  it('uses the known production origin only on its matching Vercel project', () => {
    const env = process.env;
    try {
      process.env = {
        ...env,
        GUEST_WEB_ORIGIN: '',
        VERCEL_ENV: 'production',
        VERCEL_PROJECT_PRODUCTION_URL: 'project-kudd7.vercel.app',
      };
      const req = phone();
      req.headers.origin = 'https://hms-guest-web-five.vercel.app';
      expect(guestOrigin(req)).toBe(req.headers.origin);
      process.env.VERCEL_PROJECT_PRODUCTION_URL = 'other.vercel.app';
      expect(() => guestOrigin(req)).toThrow();
    } finally {
      process.env = env;
    }
  });

  it('joins two devices without approval, pauses and invalidates both on checkout', async () => {
    const first = phone(),
      second = phone();
    const id = await request(first);
    expect(await request(first)).toBe(id);
    expect(await request(second)).not.toBe(id);
    expect(await guard.authorize(first)).toBe(true);
    expect(await guard.authorize(second)).toBe(true);
    expect(db.roomSession.create).toHaveBeenCalledTimes(1);
    stay.status = 'paused';
    await expect(guard.authorize(first)).rejects.toThrow();
    stay.status = 'active';
    const bookings = new RoomBookingService(
      db,
      { findOne: async () => booking } as any,
      null,
      null,
    );
    db.order.findMany = async () => [
      { id: '1', serviceName: 'Spa', status: 'in_progress' },
    ];
    await expect(bookings.releaseRoom(booking.id)).rejects.toThrow('Spa');
    expect(stay.status).toBe('active');
    db.order.findMany = async () => [];
    await bookings.releaseRoom(booking.id);
    await expect(guard.authorize(second)).rejects.toThrow();
    await expect(guard.authorize(first)).rejects.toThrow();
  });
  it('rejects room IDs, rotated codes and inactive bookings', async () => {
    const key = qr(booking);
    booking.qrVersion = 'rotate';
    for (const token of [room.id, key])
      await expect(controller.join(phone(), token, null)).rejects.toThrow();
    booking.status = 'confirmed';
    await expect(request(phone())).rejects.toThrow();
  });
  it('expires requests and rejects other origins', async () => {
    const browser = phone();
    const id = await request(browser);
    devices.get(id).expiresAt = new Date(0);
    expect((await controller.session(browser)).status).toBe('expired');

    browser.headers.origin = 'https://other.example.org';
    await expect(request(browser)).rejects.toThrow();
  });
});
