import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { PDFPage } from 'pdf-lib';
import { DocumentFiles } from '../src/document-pdf.mjs';
import { createHandler } from '../src/http.mjs';
import { CommerceOperations } from '../src/operations.mjs';
import { CustomerNotifications } from '../src/notifications.mjs';
import { productContent, configureProduct } from '../src/product-config.mjs';
import { validateStore } from '../src/validation.mjs';
import { NodeDatabase } from '../src/node-db.mjs';
import { CommerceService } from '../src/service.mjs';
import { cart, fixtureStore, fixtureProducts, key, fakeCheckout, payment } from './fixtures.mjs';

const origin = 'https://store-a.example';
const config = () => {
  const store = fixtureStore();
  Object.assign(store.markets[1], {
    buyerDocumentLocale: 'pl',
    purchaseInstructions: {
      origin,
      overviewPath: '/instructions',
      bySku: { couple: '/docs/pair.pdf', family: '/docs/family.pdf' },
    },
  });
  return store;
};

test('checkout uses validated market labels for explicit and default variant IDs', () => {
  const source = {
    optionGroups: [
      {
        id: 'size',
        label: 'Size',
        labels: { PL: 'Rozmiar' },
        defaultValue: 'small',
        values: [
          {
            id: 'small',
            label: 'Small',
            labels: { PL: 'Mały' },
            enabled: true,
            prices: { LT: 10, PL: 30 },
          },
        ],
      },
    ],
  };
  const product = productContent(source, ['LT', 'PL']);
  for (const choices of [undefined, { size: 'small' }]) {
    assert.deepEqual(configureProduct(product, 'PL', choices).labels, ['Rozmiar: Mały']);
    assert.equal(configureProduct(product, 'PL', choices).extra, 30);
    assert.deepEqual(configureProduct(product, 'LT', choices).labels, ['Size: Small']);
  }
  source.optionGroups[0].values[0].labels = { XX: 'Not a market' };
  assert.throws(() => productContent(source, ['LT', 'PL']), /invalid_product_options/);
});

test('instruction paths are limited to configured HTTPS store hosts and same-origin local paths', () => {
  validateStore(config());
  for (const change of [
    { origin: 'https://outside.example' },
    { origin: 'http://store-a.example' },
    { overviewPath: '//outside.example/g' },
    { overviewPath: '/../etc' },
    { bySku: { couple: 'https://outside.example' } },
  ]) {
    const store = config();
    Object.assign(store.markets[1].purchaseInstructions, change);
    assert.throws(() => validateStore(store), /invalid_purchase_instructions/);
  }
  const store = config();
  store.markets[0].buyerDocumentLocale = 'pl';
  assert.throws(() => validateStore(store), /invalid_buyer_document_locale/);
});

test('provision, quote, order and Checkout use the same localized label and amount', async (t) => {
  const db = new NodeDatabase();
  db.migrate();
  t.after(() => db.close());
  const s = new CommerceService(db),
    store = config(),
    products = fixtureProducts();
  const groups = [
    {
      id: 'size',
      label: 'Size',
      labels: { PL: 'Rozmiar' },
      defaultValue: 'small',
      values: [
        {
          id: 'small',
          label: 'Small',
          labels: { PL: 'Mały' },
          enabled: true,
          prices: { LT: 10, PL: 30 },
        },
      ],
    },
  ];
  products[0] = { ...products[0], titles: { PL: 'Zestaw' }, optionGroups: groups };
  await s.provisionStore(store, products);
  const input = { ...cart(), country: 'PL', currency: 'PLN' };
  const quoted = await s.quote(store.id, 'sandbox', input);
  const { order } = await s.createOrder(store.id, 'sandbox', input, key(30));
  assert.equal(quoted.lines[0].title, 'Zestaw — Rozmiar: Mały');
  assert.equal(order.snapshot.lines[0].title, quoted.lines[0].title);
  assert.equal(order.amount, quoted.amount);
  let captured;
  await s.checkout(store.id, 'sandbox', order.id, {
    createSession: async (source) => {
      captured = source.snapshot.lines[0];
      return fakeCheckout.createSession(source);
    },
  });
  assert.deepEqual(captured, order.snapshot.lines[0]);
  products[0].optionGroups[0].labels = { ZZ: 'bad' };
  await assert.rejects(
    s.provisionStore(fixtureStore('store_b'), products),
    /invalid_product_options/,
  );
});

test('eligible paid mail links to the purchased SKU; buyer invoices are translated and private', async (t) => {
  const db = new NodeDatabase();
  db.migrate();
  t.after(() => db.close());
  const s = new CommerceService(db),
    store = config();
  await s.provisionStore(store, fixtureProducts());
  const blobs = new Map(),
    storage = { get: async (k) => blobs.get(k), put: async (k, b) => blobs.set(k, b) };
  const font = async () =>
    new Uint8Array(readFileSync(new URL('../public/fonts/NotoSans-Regular.ttf', import.meta.url)));
  const handler = createHandler({
    service: s,
    environment: 'sandbox',
    privateStorage: storage,
    loadDocumentFont: font,
  });
  const input = { ...cart(), country: 'PL', currency: 'PLN' };
  const notes = new CustomerNotifications(s),
    ops = new CommerceOperations(s);
  const orders = [];
  for (const [i, skus] of [['couple'], ['family'], ['couple', 'family']].entries()) {
    const made = await s.createOrder(
      store.id,
      'sandbox',
      { ...input, lines: skus.map((sku) => ({ sku, quantity: 1 })) },
      key(i),
    );
    const o = made.order;
    orders.push(made);
    const payload = {
      storeId: store.id,
      environment: 'sandbox',
      orderId: o.id,
      orderNumber: 'TEST',
      eventId: 'pay_' + i,
      legalName: 'Fixture',
      kind: 'PaymentConfirmed',
      language: 'pl',
      recipient: 'test@example.test',
      currency: 'PLN',
      amount: o.amount,
    };
    const message = await notes.compose(
      {
        store_id: store.id,
        order_id: o.id,
        kind: payload.kind,
        payload_json: JSON.stringify(payload),
      },
      { from: 'sender@example.test' },
      store,
    );
    const target = origin + ['/docs/pair.pdf', '/docs/family.pdf', '/instructions'][i];
    assert.ok(message.text.includes(target));
    assert.ok(message.html.includes('href="' + target + '"'));
  }
  const [first, other] = orders,
    id = first.order.id;
  await s.checkout(store.id, 'sandbox', id, fakeCheckout);
  await s.acceptPayment(store.id, 'sandbox', payment(await s.getOrder(store.id, 'sandbox', id)));
  const originals = new DocumentFiles(s, storage, font);
  for (const kind of ['sale', 'credit']) {
    if (kind === 'credit')
      await s.confirmRefund(store.id, 'sandbox', id, {
        providerId: 're_demo',
        amount: 500,
        currency: 'PLN',
      });
    const doc = (
      await ops.issueDocument(
        store.id,
        'sandbox',
        id,
        { kind, ...(kind === 'credit' ? { refundId: 're_demo' } : {}) },
        'owner',
      )
    ).document;
    const original = await originals.ensure(store.id, 'sandbox', doc, 'owner');
    const read = (oid, token) =>
      handler(
        new Request(origin + '/api/orders/' + oid + '/documents/' + doc.id, {
          headers: { authorization: 'Bearer ' + token },
        }),
      );
    assert.equal((await read(other.order.id, other.accessToken)).status, 404);
    assert.equal((await read(id, other.accessToken)).status, 403);
    const printed = [];
    const draw = PDFPage.prototype.drawText;
    const mock = t.mock.method(PDFPage.prototype, 'drawText', function (line, options) {
      printed.push(line);
      return draw.call(this, line, options);
    });
    const resp = await read(id, first.accessToken);
    mock.mock.restore();
    assert.equal(resp.status, 200);
    assert.match(resp.headers.get('content-disposition'), /-pl\.pdf/);
    assert.ok(printed.includes(kind === 'sale' ? 'Faktura' : 'Faktura korygująca'));
    assert.match(printed.join(' '), /zł/);
    const bytes = Buffer.from(await resp.arrayBuffer());
    assert.deepEqual(Buffer.from(await (await read(id, first.accessToken)).arrayBuffer()), bytes);
    assert.equal(
      (await originals.ensure(store.id, 'sandbox', doc, 'owner')).content_hash,
      original.content_hash,
    );
  }
});
