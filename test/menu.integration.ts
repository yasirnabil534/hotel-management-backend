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
  const url = process.env.MENU_TEST_URL;
  assert(
    url && /^mongodb:\/\/127\.0\.0\.1:\d+\/menu_test\?replicaSet=/.test(url),
    'Set MENU_TEST_URL to a disposable local menu_test replica set',
  );
  process.env.DATABASE_URL = url;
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
    const service = await db.systemService.create({
      data: { hotelId, name: 'Food', serviceTemplateId: template.id },
    });
    const scope = { hotelId, serviceId: service.id };
    const admin = jwt.sign({ type: 'human', sub: user.id, role: user.type });
    const guest = jwt.sign({ type: 'room', sub: room.id });
    const request = async (
      method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      path: string,
      payload?: object,
      status = method === 'POST' ? 201 : 200,
      token = admin,
    ) => {
      const res = await app.inject({
        method,
        url: path,
        payload,
        headers: { authorization: 'Bearer ' + token },
      });
      assert.equal(res.statusCode, status, path + ' ' + res.body.slice(0, 800));
      return res.json();
    };
    const category = async (name: string, extra = {}) =>
      (await request('POST', '/categories', { ...scope, name, ...extra })).data
        .id;
    const dish = async (
      name: string,
      categoryId: string,
      subcategoryIds?: string[],
    ) =>
      (
        await request('POST', '/products', {
          ...scope,
          name,
          categoryId,
          price: 380,
          description: 'sample',
          subcategoryIds,
        })
      ).data;
    const list = async (q = '') =>
      request(
        'GET',
        '/products?serviceId=' + service.id + q,
        undefined,
        200,
        guest,
      );
    const rice = await category('Rice Dishes'),
      main = await category('Main Courses');
    const a = await category('Spicy', { parentId: rice }),
      b = await category('  SPICY ', { parentId: main });
    const biryani = await dish('Chicken Biryani', a),
      tikka = await dish('Chicken Tikka', b);
    // Existing Mongo documents predate the Prisma list and boolean defaults.
    await db.$runCommandRaw({
      update: 'Product',
      updates: [
        {
          q: { serviceId: { $oid: service.id } },
          u: { $unset: { subcategoryIds: '' } },
          multi: true,
        },
      ],
    });
    await db.$runCommandRaw({
      update: 'SystemService',
      updates: [
        {
          q: { _id: { $oid: service.id } },
          u: { $unset: { sharedMenu: '' } },
          multi: true,
        },
      ],
    });
    const menu = '/categories/menu/' + service.id;
    const preview = await request('POST', menu + '/preview');
    assert.equal(preview.groups.length, 1);
    const direct = await dish('Plain rice', rice);
    await request(
      'POST',
      menu + '/enable',
      { revision: preview.revision },
      409,
    );
    assert.equal((await list('&categoryId=' + a)).data[0].id, biryani.id);
    const latest = await request('POST', menu + '/preview');
    await request('POST', menu + '/enable', { revision: latest.revision });
    await request('POST', menu + '/enable', { revision: latest.revision });
    const subs = async () =>
      (
        await request(
          'GET',
          '/categories?kind=SUB&usage=true&serviceId=' + service.id,
        )
      ).data;
    const shared = await subs();
    assert.equal(shared.length, 1);
    assert.equal(shared[0].usageCount, 2);
    const spicy = shared[0].id;
    assert.equal(await category(' spicy ', { kind: 'SUB' }), spicy);
    const [chicken, duplicate] = await Promise.all(
      ['Chicken', 'CHICKEN'].map(n => category(n, { kind: 'SUB' })),
    );
    assert.equal(chicken, duplicate);
    assert.equal((await list('&categoryId=' + a)).total, 1);
    assert.equal((await list('&categoryId=' + b)).data[0].id, tikka.id);
    assert.equal((await list('&categoryId=' + rice)).total, 2);
    assert.deepEqual(
      (await request('GET', '/products/' + direct.id)).data.subcategoryIds,
      [],
    );
    console.log(
      'PASS migration, stale preview, concurrent reuse, legacy queries and direct products',
    );
    const lunch = await category('Lunch', { kind: 'SUB' });
    const dinner = await category('Dinner', { kind: 'SUB' });
    const bir = await category('Biryani', { kind: 'SUB' });
    const ids = [spicy, chicken, lunch, dinner, bir];
    const edit = (id: string, data: object, status = 200) =>
      request('PUT', '/products/' + id, data, status);
    await edit(biryani.id, { subcategoryIds: ids });
    await edit(tikka.id, { subcategoryIds: [spicy, chicken] });
    await dish('Beef Bhuna', main, [spicy]);
    assert.deepEqual(
      (await edit(biryani.id, { name: 'Chicken Biryani' })).data.subcategoryIds,
      ids,
    );
    assert.equal((await list('&search=SPICY%20chicken')).total, 2);
    assert.equal((await list('&search=rice%20Dishes%20lunch')).total, 1);
    const filter = '&subcategoryIds=' + spicy;
    assert.equal((await list(filter)).total, 3);
    assert.equal((await list(filter + '&categoryId=' + rice)).total, 1);
    assert.equal((await list(filter + ',' + chicken)).total, 2);
    assert.equal((await list(filter + ',' + chicken + ',' + lunch)).total, 1);
    await edit(biryani.id, { subcategoryIds: ids.slice(1) });
    assert.equal((await list(filter)).total, 2);
    await request('PATCH', '/categories/' + spicy, { name: 'Hot' });
    assert.equal((await list('&search=Hot')).total, 2);
    await request('DELETE', '/categories/' + spicy, undefined, 409);
    await request('DELETE', '/categories/' + rice, undefined, 409);
    await edit(biryani.id, { subcategoryIds: [rice] }, 400);
    await edit(tikka.id, { subcategoryIds: [] });
    assert.equal((await list(filter)).total, 1);
    const old = await dish('Older client', b);
    assert.deepEqual(old.subcategoryIds, [spicy]);
    assert.equal(old.categoryId, main);
    await dish('Plain rice', rice);
    const p1 = await list('&page=1&limit=3'),
      p2 = await list('&page=2&limit=3');
    assert.equal(
      new Set([...p1.data, ...p2.data].map(d => d.id)).size,
      p1.total,
    );
    console.log(
      'PASS multiword search, multi-select, rename, clearing, delete protection, paging',
    );
    assert.equal((await list('&search=noMatchingDish')).total, 0);
    assert.equal((await list('&search=plain')).total, 2);
    const moved = await edit(biryani.id, { categoryId: main });
    assert.deepEqual(moved.data.subcategoryIds, ids.slice(1));
    const other = await db.systemService.create({
      data: { hotelId, serviceTemplateId: template.id },
    });
    const foreign = await db.category.create({
      data: { hotelId, serviceId: other.id, kind: 'SUB', name: 'Elsewhere' },
    });
    await edit(tikka.id, { subcategoryIds: [foreign.id] }, 400);
    const anotherHotel = await db.hotel.create({
      data: { ownerId: user.id, name: 'Other', address: 'Local' },
    });
    const unrelated = await db.systemService.create({
      data: { hotelId: anotherHotel.id, serviceTemplateId: template.id },
    });
    const outside = await db.category.create({
      data: {
        hotelId: anotherHotel.id,
        serviceId: unrelated.id,
        kind: 'SUB',
        name: 'Private',
      },
    });
    await request('GET', '/categories/' + outside.id, undefined, 403, guest);
    await request(
      'GET',
      '/categories?serviceId=' + unrelated.id,
      undefined,
      403,
      guest,
    );
    await request(
      'POST',
      '/categories/menu/' + unrelated.id + '/preview',
      {},
      403,
    );
    await edit(tikka.id, { subcategoryIds: [outside.id] }, 400);
    assert.equal(
      (
        await request('GET', '/categories?kind=SUB', undefined, 200, guest)
      ).data.some(c => c.id === outside.id),
      false,
    );
    await request('GET', '/products?hotelId=' + user.id, undefined, 403, guest);
    await request(
      'POST',
      '/categories',
      { ...scope, name: 'invalid' },
      403,
      guest,
    );
    await request('GET', '/categories', undefined, 401, '');
    const order = await request(
      'POST',
      '/orders',
      {
        hotelId,
        roomId: room.id,
        orderProducts: [{ productId: biryani.id, price: 380, quantity: 2 }],
      },
      201,
      guest,
    );
    assert.equal(order.data.total, 760);
    assert.equal(order.data.OrderProduct[0].productId, biryani.id);
    console.log('PASS scope, roles and guest app order payload');
  } finally {
    await app.close();
  }
}
run().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
