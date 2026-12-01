import test from 'node:test';
import assert from 'node:assert/strict';
import { NodeDatabase } from '../src/node-db.mjs';
import { CommerceService } from '../src/service.mjs';
import { createHandler } from '../src/http.mjs';
import { ProductReviews, REVIEW_CONSENT } from '../src/reviews.mjs';
import { fixtureStore, fixtureProducts, cart, key } from './fixtures.mjs';

const storeId = 'store_a';
const lt = 'https://store-a.example';
const pl = 'https://regional.example';
const photo = 'UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==';
const day = 86400000;
function settings() {
  const config = fixtureStore(storeId);
  config.hosts = ['store-a.example', 'regional.example', 'admin.example'];
  config.checkout = { successUrl: lt + '/cart', cancelUrl: lt + '/cart' };
  config.markets.find((market) => market.country === 'PL').reviewFormUrl = pl + '/napisz-opinie';
  config.markets.push(
    { ...config.markets[0], country: 'LV' },
    { ...config.markets[0], country: 'DE', checkoutEnabled: false },
  );
  return config;
}

async function setup(t) {
  const db = new NodeDatabase();
  db.migrate();
  t.after(() => db.close());
  let now = Date.UTC(2026, 9, 20);
  const s = new CommerceService(db, { now: () => now });
  const products = fixtureProducts(50);
  for (const product of products) product.prices.LV = product.prices.LT;
  await s.provisionStore(settings(), products);
  const blobs = new Map();
  const storage = {
    put: async (k, bytes) => blobs.set(k, bytes),
    get: async (k) => blobs.get(k),
  };
  const reviews = new ProductReviews(s, storage);
  await reviews.saveSettings(
    storeId,
    'sandbox',
    {
      version: 0,
      enabled: true,
      delayDays: 30,
      origin: lt,
      lastOrderNumber: 9877,
    },
    'fixture_owner',
  );
  const handle = createHandler({
    service: s,
    environment: 'sandbox',
    privateStorage: storage,
    publicAbuseGuard: async () => {},
  });
  const post = (origin, path, body) =>
    handle(
      new Request(origin + '/api/reviews/' + path, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
  async function order(country, n, legacy = false, paid = true) {
    const customer = {
      name: 'Example Buyer',
      email: 'buyer@example.test',
      phone: '+48600000000',
      address: {
        country,
        line1: 'Example 1',
        city: 'Example',
        postalCode: country === 'PL' ? '00-001' : country === 'LV' ? 'LV-1001' : '00000',
      },
    };
    const created = (
      await s.createOrder(
        storeId,
        'sandbox',
        {
          ...cart(),
          country,
          currency: country === 'PL' ? 'PLN' : 'EUR',
          customer,
          reviewRequestConsent: REVIEW_CONSENT,
        },
        key(n),
      )
    ).order;
    const snapshot = created.snapshot;
    if (legacy) delete snapshot.country;
    await s
      .stmt(
        'UPDATE orders SET snapshot_json=?,payment_state=?,payment_id=? WHERE store_id=? AND id=?',
        JSON.stringify(snapshot),
        paid ? 'paid' : 'pending',
        paid ? 'pi_fixture' + n : null,
        storeId,
        created.id,
      )
      .run();
    return s.getOrder(storeId, 'sandbox', created.id);
  }
  return {
    s,
    reviews,
    post,
    order,
    blobs,
    advance: (days) => {
      now += days * day;
    },
  };
}

test('only an eligible order of the requested market receives access mail, with neutral replies and existing grant limit', async (t) => {
  const { s, order, post } = await setup(t);
  const local = await order('LT', 21, true);
  const polish = await order('PL', 22);
  const waiting = await order('PL', 23, false, false);
  const request = async (target, item, path) => {
    const response = await post(target, path, {
      orderNumber: item.orderNumber,
      email: 'buyer@example.test',
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { accepted: true });
  };
  await request(lt, polish, 'request');
  await request(pl, local, 'pl/request');
  await request(pl, waiting, 'pl/request');
  assert.equal((await s.one('SELECT count(*) n FROM review_grants')).n, 0);
  await request(lt, local, 'request');
  for (let i = 0; i < 4; i++) await request(pl, polish, 'pl/request');
  assert.equal((await s.one('SELECT count(*) n FROM review_grants')).n, 4);
  const mails = await s.rows('SELECT order_id,payload_json FROM customer_notifications');
  assert.equal(mails.length, 4);
  for (const mail of mails) {
    const payload = JSON.parse(mail.payload_json);
    const expected = mail.order_id === polish.id ? pl + '/napisz-opinie' : lt + '/atsiliepimas';
    assert.equal(payload.reviewUrl.split('#')[0], expected);
    assert.equal(payload.stopUrl.split('#')[0], expected);
    assert.match(payload.reviewUrl, /#token=rv1_[0-9a-f]{64}$/);
    assert.match(payload.stopUrl, /#stop=rv1_[0-9a-f]{64}$/);
  }
});

test('photo, access, submission and opt-out follow the paid order on both route versions; legacy and expiry remain intact', async (t) => {
  const { s, order, post, reviews, blobs, advance } = await setup(t);
  const local = await order('LT', 24, true);
  const polish = await order('PL', 25);
  const lg = await reviews.grant(storeId, 'sandbox', local.id);
  const pg = await reviews.grant(storeId, 'sandbox', polish.id);
  const review = {
    sku: 'couple',
    authorName: 'Example buyer',
    title: 'Opinia',
    body: 'Test lokalnej moderacji.',
    rating: 5,
    publicationConsent: true,
  };
  for (const [origin, prefix, grant] of [
    [pl, 'pl/', lg],
    [pl, '', lg],
    [lt, '', pg],
  ]) {
    for (const [action, fields] of [
      ['access', {}],
      ['photos', { bytes: photo }],
      ['submit', review],
      ['stop', {}],
    ]) {
      const result = await post(origin, prefix + action, {
        ...fields,
        token: grant.token,
      });
      assert.equal(result.status, 403);
      assert.deepEqual(await result.json(), { error: 'review_link_invalid' });
    }
  }
  assert.equal((await post('https://admin.example', 'access', { token: lg.token })).status, 404);
  assert.equal((await post(lt, 'pl/access', { token: lg.token })).status, 404);
  assert.equal((await s.one('SELECT count(*) n FROM product_reviews')).n, 0);
  assert.equal((await s.one('SELECT count(*) n FROM review_optouts')).n, 0);
  assert.equal(blobs.size, 0);
  assert.equal((await post(lt, 'access', { token: lg.token })).status, 200);
  const verified = await post(pl, 'pl/access', { token: pg.token });
  assert.equal(verified.status, 200);
  assert.equal((await verified.json()).products[0].sku, 'couple');
  const uploaded = await post(pl, 'pl/photos', {
    token: pg.token,
    bytes: photo,
  });
  assert.equal(uploaded.status, 201);
  const photoId = (await uploaded.json()).id;
  const submitted = await post(pl, 'pl/submit', {
    ...review,
    token: pg.token,
    photoIds: [photoId],
  });
  assert.equal(submitted.status, 201);
  assert.equal((await submitted.json()).state, 'pending');
  assert.equal(blobs.size, 1);
  assert.equal((await post(pl, 'access', { token: pg.token })).status, 200);
  for (const path of ['pl/stop', 'stop']) {
    const result = await post(pl, path, { token: pg.token });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { stopped: true });
  }
  assert.equal((await s.one('SELECT count(*) n FROM review_optouts')).n, 1);
  advance(91);
  assert.equal((await post(pl, 'pl/access', { token: pg.token })).status, 403);
});

test('scheduled invitations use the official Polish form and stop suppresses outstanding and future invitations', async (t) => {
  const { s, order, reviews, advance, post } = await setup(t);
  const polish = await order('PL', 30);
  const stopped = await order('PL', 31);
  for (const candidate of [polish, stopped]) {
    await s
      .stmt(
        "UPDATE orders SET fulfillment_state='labelled' WHERE store_id=? AND id=?",
        storeId,
        candidate.id,
      )
      .run();
    await reviews.markShipped(storeId, 'sandbox', candidate.id, 'fixture_owner');
  }
  const stoppedGrant = await reviews.grant(storeId, 'sandbox', stopped.id);
  assert.equal((await post(pl, 'pl/stop', { token: stoppedGrant.token })).status, 200);
  advance(29);
  await reviews.schedule(storeId, 'sandbox');
  assert.equal(
    (await s.one("SELECT count(*) n FROM customer_notifications WHERE kind='ReviewInvitation'")).n,
    0,
  );
  advance(1);
  await reviews.schedule(storeId, 'sandbox');
  await reviews.schedule(storeId, 'sandbox');
  const mails = await s.rows(
    "SELECT order_id,payload_json FROM customer_notifications WHERE kind='ReviewInvitation'",
  );
  assert.equal(mails.length, 1);
  assert.equal(mails[0].order_id, polish.id);
  const { reviewUrl, stopUrl } = JSON.parse(mails[0].payload_json);
  assert.equal(reviewUrl.split('#')[0], pl + '/napisz-opinie');
  assert.equal(stopUrl.split('#')[0], pl + '/napisz-opinie');
  const token = new URLSearchParams(new URL(stopUrl).hash.slice(1)).get('stop');
  assert.equal(await reviews.canInvite(storeId, 'sandbox', polish.id), true);
  assert.equal((await post(pl, 'pl/stop', { token })).status, 200);
  assert.equal(await reviews.canInvite(storeId, 'sandbox', polish.id), false);
});

test('the legacy Lithuanian invitation for a configured Latvian order still works only on its issuing form', async (t) => {
  const { s, order, reviews, advance, post } = await setup(t);
  const lv = await order('LV', 42);
  await s
    .stmt(
      "UPDATE orders SET fulfillment_state='labelled' WHERE store_id=? AND id=?",
      storeId,
      lv.id,
    )
    .run();
  await reviews.markShipped(storeId, 'sandbox', lv.id, 'fixture_owner');
  advance(30);
  await reviews.schedule(storeId, 'sandbox');
  const mail = await s.one(
    "SELECT payload_json FROM customer_notifications WHERE kind='ReviewInvitation' AND order_id=?",
    lv.id,
  );
  const { reviewUrl, stopUrl } = JSON.parse(mail.payload_json);
  assert.equal(reviewUrl.split('#')[0], lt + '/atsiliepimas');
  const token = new URLSearchParams(new URL(stopUrl).hash.slice(1)).get('stop');
  assert.equal((await post(pl, 'pl/access', { token })).status, 403);
  assert.equal((await post(lt, 'access', { token })).status, 200);
  assert.equal((await post(lt, 'stop', { token })).status, 200);
  assert.equal(await reviews.canInvite(storeId, 'sandbox', lv.id), false);
});
