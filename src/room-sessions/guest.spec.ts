import { GuestController } from './guest.controller';
import { GuestOrJwtGuard, deviceId, guestOrigin } from './guest-access';
import { RoomBookingService } from '../room-bookings/room-booking.service';

describe('browser room access', () => {
  const room = { id: 'a'.repeat(24), hotelId: 'hotel', name: 'Suite 1' };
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
    stay = null;
    db = {
      $transaction: callback => callback(db),
      room: { findUnique: async () => room, update: jest.fn() },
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
        create: async ({ data }) =>
          devices.set(data.id, { ...data, status: 'pending' }),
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
        create: jest.fn(async ({ data }) => (stay = { ...data, id: 'stay' })),
        updateMany: async ({ data }) => Object.assign(stay, data),
      },
      roomBooking: { update: jest.fn() },
    };
    controller = new GuestController(db);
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
    await controller.join(req, room.id, response as any);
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

  it('requires individual approval and invalidates the stay at checkout', async () => {
    const first = phone(),
      second = phone();
    const id = await request(first);
    expect(await request(first)).toBe(id);
    expect((await controller.session(first)).code).toMatch(/^\d{6}$/);
    await expect(guard.authorize(first)).rejects.toThrow();
    await expect(
      controller.decide(
        { user: { type: 'human', userId: 'another' } },
        id,
        'approve',
      ),
    ).rejects.toThrow();
    await controller.decide(admin, id, 'approve');
    expect(await guard.authorize(first)).toBe(true);
    const other = await request(second);
    expect(other).not.toBe(id);
    await expect(guard.authorize(second)).rejects.toThrow();
    await controller.decide(admin, other, 'approve');
    expect(db.roomSession.create).toHaveBeenCalledTimes(1);
    stay.status = 'paused';
    await expect(guard.authorize(first)).rejects.toThrow();
    stay.status = 'active';
    expect(await guard.authorize(second)).toBe(true);
    const bookings = new RoomBookingService(
      db,
      { findOne: async () => ({ roomId: room.id, status: 'booked' }) } as any,
      null,
      null,
    );
    await bookings.releaseRoom('booking');
    await expect(guard.authorize(first)).rejects.toThrow();
    await expect(guard.authorize(second)).rejects.toThrow();
    expect(stay.status).toBe('ended');
  });
  it('does not recreate rejected requests while polling', async () => {
    const browser = phone();
    const id = await request(browser);
    await controller.decide(admin, id, 'reject');
    expect((await controller.session(browser)).status).toBe('rejected');
    await expect(controller.decide(admin, id, 'approve')).rejects.toThrow();
    expect(devices.size).toBe(1);
  });
  it('expires requests and rejects other origins', async () => {
    const browser = phone();
    const id = await request(browser);
    devices.get(id).expiresAt = new Date(0);
    expect((await controller.session(browser)).status).toBe('expired');
    await expect(controller.decide(admin, id, 'approve')).rejects.toThrow();
    browser.headers.origin = 'https://other.example.org';
    await expect(request(browser)).rejects.toThrow();
  });
});
