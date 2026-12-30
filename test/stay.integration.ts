// Runs only against a disposable local replica set, never the application database.
import { strict as assert } from 'node:assert';
import { JwtService } from '@nestjs/jwt';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { PrismaService } from '../src/prisma/prisma.service';

async function run() {
  const url = process.env.STAY_TEST_URL;
  assert(
    url &&
      /^mongodb:\/\/127\.0\.0\.1:\d+\/stay_test[0-9]*\?replicaSet=/.test(url),
    'Set STAY_TEST_URL to a disposable local stay_test replica set',
  );
  process.env.DATABASE_URL = url;
  process.env.GUEST_WEB_ORIGIN = 'https://guest.test';
  process.env.JWT_SECRET = 'disposable-test-only';
  const { AppModule } = await import('../src/app.module');
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter(),
    { logger: false, abortOnError: false },
  );
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: false }));
  await app.init();
  const db = app.get(PrismaService);
  const jwt = new JwtService({ secret: process.env.JWT_SECRET });
  try {
    assert.equal(await db.user.count(), 0, 'Use a fresh test database');
    await db.$runCommandRaw({
      createIndexes: 'Checkout',
      indexes: [
        {
          key: { bookingId: 1, device: 1, requestId: 1 },
          name: 'Checkout_bookingId_device_requestId_key',
          unique: true,
        },
      ],
    });
    const user = await db.user.create({
      data: {
        name: 'Manager',
        email: 'menu@example.test',
        password: 'test',
        type: 'hotel-management',
      },
    });
    const hotel = await db.hotel.create({
      data: { name: 'Test', address: 'local', ownerId: user.id },
    });
    const hotelId = hotel.id;
    await db.user.update({ where: { id: user.id }, data: { hotelId } });
    const room = await db.room.create({
      data: { name: 'Test', hotelId, roomCode: 'test', password: 'test' },
    });
    const template = await db.serviceTemplate.create({
      data: { name: 'Food' },
    });
    const photo = 'data:image/png;base64,Zm9v';
    const service = await db.systemService.create({
      data: { hotelId, name: 'Food', image: photo, serviceTemplateId: template.id },
    });
    const scope = { hotelId, serviceId: service.id };
    const admin = jwt.sign({ type: 'human', sub: user.id, role: user.type });
    const food = service;
    const spa = await db.systemService.create({
      data: { hotelId, name: 'Spa', serviceTemplateId: template.id },
    });
    const lines: { productId: string; quantity: number; price: number }[] = [];
    for (const s of [food, spa]) {
      const cat = await db.category.create({
        data: { name: 'Main', hotelId, serviceId: s.id, images: [photo] },
      });
      const product = await db.product.create({
        data: {
          name: s.name,
          description: 'test',
          images: [photo],
          price: s.id === food.id ? 100 : 120,
          categoryId: cat.id,
          hotelId,
          serviceId: s.id,
        },
      });
      lines.push({ productId: product.id, price: product.price, quantity: 1 });
    }
    const desk = { authorization: 'Bearer ' + admin };
    const phone = { 'x-guest-web': '1', origin: 'https://guest.test' };
    async function api(
      method: any,
      url: string,
      payload?: any,
      headers: any = desk,
      status = method === 'POST' ? 201 : 200,
    ) {
      const response = await app.inject({ url, method, payload, headers });
      assert.equal(
        response.statusCode,
        status,
        url + ' ' + response.body.slice(0, 360),
      );
      return { ...response.json(), cookie: response.cookies[0]?.value };
    }
    const create = async () =>
      (
        await api('POST', '/room-bookings', {
          roomId: room.id,
          userName: 'Guest',
          roomPrice: 500,
          numberOfNights: 1,
          status: 'confirmed',
          checkInDate: '2026-12-30',
          checkOutDate: '2026-12-31',
        })
      ).data.id;
    const unused = await create();
    const unusedPath = '/room-bookings/' + unused;
    const oldQr = (await api('GET', '/guest/bookings/' + unused)).token;
    const employee = await db.user.create({ data: {
      name: 'Staff', type: 'hotel-staff', hotelId, email: 'staff@example.test', password: 'test',
    } });
    const staffHeaders = { authorization: 'Bearer ' + jwt.sign({
      type: 'human', sub: employee.id, role: employee.type,
    }) };
    await api('DELETE', unusedPath, undefined, staffHeaders, 403);
    await api('DELETE', unusedPath);
    assert.equal(await db.roomBooking.findUnique({where:{id:unused}}),null);
    assert.equal((await db.room.findUniqueOrThrow({where:{id:room.id}})).status,'available');
    await api('POST', '/guest/join', {token:oldQr}, phone, 404);
    const id = await create();
    const path = '/guest/bookings/' + id,
      booking = '/room-bookings/' + id;
    const { token } = await api('GET', path);
    await api('POST', '/guest/join', { token }, phone, 404);
    await api('PATCH', booking, { status: 'checked-in' });
    await api('DELETE', booking, undefined, desk, 409);
    await api('DELETE', '/rooms/' + room.id, undefined, desk, 409);
    async function join(token: string) {
      const req = await api('POST', '/guest/join', { token }, phone);
      const headers = { ...phone, cookie: 'hms_guest=' + req.cookie };
      const { sessionId } = await api(
        'GET',
        '/guest/session',
        undefined,
        headers,
      );
      assert(sessionId);
      return { ...headers, 'x-guest-stay': sessionId };
    }
    const devices = await Promise.all(
      Array.from({ length: 9 }, () => join(token)),
    );
    const [a, b] = devices;
    assert.equal(new Set(devices.map(d => d.cookie)).size, devices.length);
    assert.equal(new Set(devices.map(d => d['x-guest-stay'])).size, 1);
    assert.equal(a['x-guest-stay'], b['x-guest-stay']);
    const catalog = [
      ['/dynamic-services/hotel/' + hotelId + '?', 'service'],
      ['/categories?serviceId=' + food.id + '&', 'category'],
      ['/products?serviceId=' + food.id + '&', 'product'],
    ];
    for (const [url, kind] of catalog) {
      const compact = await api('GET', url + 'images=deferred', undefined, a);
      const json = JSON.stringify(compact);
      assert(!json.includes('base64,'));
      const ref = json.match(new RegExp('/guest/media/' + kind + '/[a-f0-9]{24}'));
      assert(ref, json.slice(0, 200));
      assert.equal((await api('GET', ref[0], undefined, b)).src, photo);
      await api('GET', ref[0], undefined, phone, 401);
      const legacy = await api('GET', url, undefined, a);
      assert(JSON.stringify(legacy).includes(photo));
    }
    const otherHotel = await db.hotel.create({
      data: { name: 'Other', address: 'local', ownerId: user.id },
    });
    const spare = await db.room.create({data:{
      hotelId, name: 'Unused', roomCode: 'unused', password:'test',
    }});
    const foreign = await db.room.create({data:{
      hotelId:otherHotel.id, name: 'Other', roomCode: 'other', password:'test',
    }});
    await api('DELETE', '/rooms/' + foreign.id, undefined, desk, 404);
    await api('DELETE', '/rooms/' + spare.id, undefined, staffHeaders, 403);
    await api('DELETE', '/rooms/' + spare.id);
    const legacy = await db.order.create({data:{hotelId, total:10, status:'cancelled'}});
    await api('DELETE', '/orders/' + legacy.id, undefined, staffHeaders, 403);
    await api('DELETE', '/orders/' + legacy.id);
    const otherService = await db.systemService.create({
      data: {
        hotelId: otherHotel.id,
        name: 'Private',
        image: photo,
        serviceTemplateId: template.id,
      },
    });
    const media = '/guest/media/service/';
    assert.equal((await api('GET', media + otherService.id, undefined, a)).src, null);
    await api('GET', media + food.id, undefined, { ...a, 'x-guest-stay': 'wrong' }, 401);
    await api('GET', media + food.id, undefined, { ...phone, cookie: a.cookie }, 403);
    const body = {
      roomId: room.id,
      hotelId,
      orderProducts: lines,
      requestId: 'unique-guest-attempt',
      method: 'room',
    };
    const place = (h: any) => api('POST', '/orders', body, h);
    await Promise.all([place(a), place(b), place(a)]);
    await api('POST', '/orders', { ...body, method: 'cash' }, a, 409);
    await api(
      'POST',
      '/orders',
      { ...body, orderProducts: [lines[0]] },
      a,
      409,
    );
    await api(
      'POST',
      '/orders',
      { ...body, orderProducts: [...lines].reverse() },
      a,
    );
    const orders = async (h: any) =>
      (await api('GET', '/orders/tracking/me', undefined, h)).data;
    const received = await orders(b);
    assert.equal(received.length, 4);
    assert.equal(received.filter(o => o.mine).length, 2);
    const summary = async () => api('GET', path);
    assert.equal((await summary()).bill.balance, 940);
    const foodOrder = received.find(o => o.mine && o.serviceName === 'Food');
    const spaOrder = received.find(o => o.mine && o.serviceName === 'Spa');
    const change = (o: any, status: string) =>
      api('PATCH', '/orders/' + o.id + '/status', { status });
    await change(foodOrder, 'done');
    assert.equal(
      (await orders(a)).find(o => o.id === spaOrder.id).status,
      'pending',
    );
    await api('PATCH', '/orders/' + spaOrder.id + '/cancel', {}, a, 403);
    await change(spaOrder, 'in_progress');
    await api('PATCH', '/orders/' + spaOrder.id + '/cancel', {}, b, 400);
    await api('POST', booking + '/release', {}, desk, 409);
    await api('PATCH', booking, { status: 'checked-out' }, desk, 409);
    await api('PATCH', '/orders/' + spaOrder.id + '/cancel', {}, desk);
    await api('DELETE', '/orders/' + spaOrder.id, undefined, desk, 409);
    for (const o of received.filter(o => !o.mine)) await change(o, 'done');
    assert.equal((await summary()).bill.balance, 820);
    await api('POST', path + '/pause', {});
    await api('GET', '/orders/tracking/me', undefined, b, 401);
    await api('POST', path + '/resume', {});
    await api('POST', path + '/rotate', {});
    await api('POST', '/guest/join', { token }, phone, 404);
    await api('GET', '/orders/tracking/me', undefined, a, 401);
    await api('GET', '/guest/media/service/' + food.id, undefined, a, 401);
    const rotated = (await summary()).token;
    const c = await join(rotated);
    assert.equal((await orders(c)).length, 4);
    await api('POST', booking + '/release', {}, desk, 409);
    const payments = await Promise.all(
      Array.from({ length: 4 }, () =>
        app.inject({
          method: 'POST',
          url: booking + '/payment',
          headers: desk,
          payload: { amount: 820 },
        }),
      ),
    );
    assert.deepEqual(
      payments.map(p => p.statusCode).sort(),
      [201, 409, 409, 409],
    );
    assert.equal((await summary()).bill.paid, 820);
    await api('POST', booking + '/release', {});
    await api('DELETE', booking, undefined, desk, 409);
    await api('POST', '/guest/join', { token: rotated }, phone, 404);
    await api('GET', '/orders/tracking/me', undefined, c, 401);
    const next = await create();
    await api('PATCH', '/room-bookings/' + next, { status: 'checked-in' });
    const d = await join((await api('GET', '/guest/bookings/' + next)).token);
    assert.equal((await orders(d)).length, 0);
    const settings = '/guest/settings/' + hotelId;
    await api('POST', settings, { roomBilling: false });
    await api('POST', '/orders', body, d, 400);
    await api('POST', '/orders', { ...body, method: 'online' }, d, 400);
    const cash = { ...body, method: 'cash' };
    const { data: receipt } = await api('POST', '/orders', cash, d);
    assert.equal(receipt.payment, 'cash due');
    assert.equal((await api('POST', '/orders', cash, d)).data.id, receipt.id);
    const [first, second] = await orders(d);
    assert.equal(first.payment, 'cash due');
    const billNow = async () =>
      (await api('GET', '/guest/bill', undefined, d)).bill;
    assert.deepEqual(
      [(await billNow()).balance, (await billNow()).paid],
      [500, 0],
    );
    const deskCash = '/guest/bookings/' + next + '/collect-cash';
    const reference = first.id;
    await api('POST', deskCash, { reference }, d, 401);
    await api('POST', deskCash, { reference });
    await api('POST', deskCash, { reference }, desk, 409);
    assert.equal((await billNow()).cashPaid, first.total);
    assert.equal((await billNow()).balance, 500);
    await api('PATCH', '/orders/' + reference + '/cancel', {}, d);
    await api('PATCH', '/orders/' + second.id + '/cancel', {}, d);
    assert.equal(
      (await orders(d)).find(o => o.id === reference).payment,
      'cash refund due',
    );
    await api('POST', '/guest/bookings/' + next + '/refund-cash', {
      reference,
    });
    assert.equal((await billNow()).cashPaid, 0);
    await api(
      'POST',
      '/orders',
      { ...cash, requestId: 'cash-for-service', orderProducts: [lines[0]] },
      d,
    );
    const third = (await orders(d)).find(o => o.payment === 'cash due');
    await change(third, 'done');
    const blocked = await api(
      'POST',
      '/room-bookings/' + next + '/release',
      {},
      desk,
      409,
    );
    assert.match(blocked.error, /cash/);
    await api('POST', deskCash, { reference: third.id });
    assert.equal((await billNow()).cashPaid, third.total);
    assert.equal((await billNow()).balance, 500);
    if (!process.argv.includes('--cash-only')) {
      // Verify that callbacks for previously created online transactions still reconcile.
      Object.assign(process.env, {
        SSL_HOTEL_ID: hotelId,
        SSL_STORE_ID: 'test',
        SSL_STORE_PASSWORD: 'test',
        PAYMENT_API_ORIGIN: 'https://api.test',
        SSL_MODE: 'sandbox',
      });
      const source = await db.checkout.findUniqueOrThrow({
        where: { id: receipt.id },
      });
      const legacy = await db.checkout.create({
        data: {
          ...source,
          id: undefined,
          requestId: 'legacy-online',
          state: 'waiting',
          groups: source.groups as any,
        },
      });
      const originalFetch = global.fetch;
      let transaction = '',
        amount = 0;
      global.fetch = (async (url: string, opts?: any) => {
        assert(url.startsWith('https://sandbox.sslcommerz.com/'));
        if (opts?.method === 'POST') {
          transaction = opts.body.get('tran_id');
          return Response.json({
            status: 'SUCCESS',
            GatewayPageURL: 'https://sandbox.sslcommerz.com/test',
          });
        }
        if (url.includes('refund_ref_id'))
          return Response.json({ status: 'refunded' });
        if (url.includes('refund_amount'))
          return Response.json({ status: 'success', refund_ref_id: 'testing' });
        return Response.json({
          tran_id: transaction,
          status: 'VALID',
          risk_level: '0',
          currency: 'BDT',
          amount,
          bank_tran_id: 'bank',
        });
      }) as any;
      try {
        transaction = legacy.id;
        await api('POST', '/room-bookings/' + next + '/release', {}, desk, 409);
        const notify = async (status = 201) => {
          const resp = await app.inject({
            url: '/guest/payment/ipn',
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            payload: 'tran_id=' + transaction + '&val_id=valid',
          });
          assert.equal(resp.statusCode, status, resp.body);
        };
        await notify(400);
        amount = 220;
        await notify();
        await notify();
        const paid = (await orders(d)).filter(o => o.groupId === transaction);
        assert.equal(paid.length, 2);
        await api('PATCH', '/orders/' + paid[0].id + '/cancel', {}, d);
        await api('POST', '/guest/bookings/' + next + '/refund', {
          reference: paid[0].id,
        });
        const { bill } = await api('GET', '/guest/bill', undefined, d);
        assert.equal(bill.onlinePaid, 220 - paid[0].total);
        assert.equal(bill.balance, 500);
      } finally {
        global.fetch = originalFetch;
      }
      const pending = (await orders(d)).find(o => o.status === 'pending');
      await change(pending, 'done');
    }
    // Two staff/guest operations may read the same initial state. Only one may commit.
    await api('POST', settings, { roomBilling: true });
    const order = await api(
      'POST',
      '/orders',
      { ...body, requestId: 'attempt-for-race', orderProducts: [lines[0]] },
      d,
    );
    const target = (await orders(d)).find(o => o.groupId === order.data.id);
    const [work, cancel] = await Promise.all([
      app.inject({
        url: '/orders/' + target.id + '/status',
        method: 'PATCH',
        headers: desk,
        payload: { status: 'in_progress' },
      }),
      app.inject({
        url: '/orders/' + target.id + '/cancel',
        method: 'PATCH',
        headers: d,
        payload: {},
      }),
    ]);
    const outcome = await db.order.findUniqueOrThrow({
      where: { id: target.id },
    });
    assert.notEqual(work.statusCode === 200, cancel.statusCode === 200);
    assert.equal(
      outcome.status,
      work.statusCode === 200 ? 'in_progress' : 'cancelled',
    );
    const remaining = (await api('GET', '/guest/bill', undefined, d)).bill
      .balance;
    assert.equal(remaining, outcome.status === 'cancelled' ? 500 : 600);
    if (outcome.status === 'in_progress') await change(outcome, 'done');
    await api('POST', '/room-bookings/' + next + '/payment', {
      amount: remaining,
    });
    const [release, submit] = await Promise.all([
      app.inject({
        url: '/room-bookings/' + next + '/release',
        method: 'POST',
        headers: desk,
        payload: {},
      }),
      app.inject({
        url: '/orders',
        method: 'POST',
        headers: d,
        payload: { ...body, requestId: 'checkout-race-test' },
      }),
    ]);
    const final = await db.roomBooking.findUniqueOrThrow({
      where: { id: next },
    });
    assert.notEqual(release.statusCode === 201, submit.statusCode === 201);
    assert.equal(
      final.status,
      submit.statusCode === 201 ? 'checked-in' : 'checked-out',
    );
    assert.equal(final.balance, submit.statusCode === 201 ? 220 : 0);
    console.log(
      'Booking lifecycle, concurrency, QR, order and billing checks passed',
    );
  } finally {
    await app.close();
  }
}
run().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
