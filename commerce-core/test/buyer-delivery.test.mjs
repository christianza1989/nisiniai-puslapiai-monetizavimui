import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import Stripe from 'stripe';
import { NodeDatabase } from '../src/node-db.mjs';
import { CommerceService } from '../src/service.mjs';
import { BuyerDeliveryQuotes } from '../src/buyer-delivery.mjs';
import { CatalogOperations } from '../src/catalog.mjs';
import { ShippingOperations } from '../src/shipping.mjs';
import { ShipmentCommands } from '../src/shipment-commands.mjs';
import { ShippingAutomation } from '../src/shipping-automation.mjs';
import { StripeCheckoutAdapter } from '../src/stripe-adapter.mjs';
import { fixtureStore, fixtureProducts, cart, key, fakeCheckout, payment } from './fixtures.mjs';
test('buyer shipping price is provider-bound, address/cart/profile scoped and persists into one replayable order after quote expiry', async () => {
  let now = Date.now(),
    calls = 0;
  const db = new NodeDatabase();
  db.migrate();
  const s = new CommerceService(db, { now: () => now });
  const config = {
    ...fixtureStore(),
    shippingAccountRef: 'carrier_fixture',
    requireQuote: true,
    requireTerms: true,
    requireCustomer: true,
    dispatch: { country: 'LT', city: 'Vilnius', postalCode: '02211' },
    markets: [
      {
        country: 'LT',
        currency: 'EUR',
        policyVersion: 'terms_v1',
        delivery: [
          {
            id: 'door',
            kind: 'door',
            amount: 0,
            pricing: 'carrier',
            serviceIds: ['42'],
            label: 'Kurjeris',
          },
        ],
      },
    ],
  };
  await s.provisionStore(
    config,
    fixtureProducts().map((p) => ({ ...p, prices: { LT: p.prices.LT } })),
  );
  const input = {
    ...cart(),
    deliveryId: 'door',
    customer: {
      name: 'Test User',
      email: 'buyer@example.test',
      phone: '+37060000000',
      address: { country: 'LT', line1: 'Testinė g. 1', city: 'Vilnius', postalCode: '01101' },
    },
  };
  const adapter = {
    environment: 'sandbox',
    accountRef: 'carrier_fixture',
    provider: 'fixture',
    quote: async (p) => {
      calls++;
      assert.equal(p.parcels[0].weightGrams, 2000);
      return [{ serviceId: '42', name: 'Actual fixture quote', amount: 699, currency: 'EUR' }];
    },
  };
  const delivery = new BuyerDeliveryQuotes(s),
    offered = await delivery.create('store_a', 'sandbox', { ...input, id: 'rate_1' }, adapter);
  await delivery.create('store_a', 'sandbox', { ...input, id: 'rate_1' }, adapter);
  assert.equal(calls, 1);
  assert.equal(offered.amount, 699);
  const priced = { ...input, deliveryQuoteId: offered.id },
    q = await s.quote('store_a', 'sandbox', priced);
  assert.equal(q.amount, 3899);
  const body = { ...priced, quoteHash: q.quoteHash, acceptedPolicyVersion: 'terms_v1' };
  const made = await s.createOrder('store_a', 'sandbox', body, key(1));
  now += 300001;
  assert.equal((await s.createOrder('store_a', 'sandbox', body, key(1))).order.id, made.order.id);
  await assert.rejects(s.quote('store_a', 'sandbox', priced), /delivery_quote_conflict/);
  const offered2 = await delivery.create('store_a', 'sandbox', { ...input, id: 'rate_2' }, adapter);
  const original = (await new CatalogOperations(s).list('store_a', 'sandbox')).find(
    (p) => p.sku === 'couple',
  );
  await new CatalogOperations(s).revise(
    'store_a',
    'sandbox',
    {
      id: 'price_change',
      basisHash: original.basisHash,
      definition: { ...original, enabled: true, prices: { LT: 3500 } },
    },
    'operator',
  );
  await assert.rejects(
    s.quote('store_a', 'sandbox', { ...input, deliveryQuoteId: offered2.id }),
    /delivery_quote_conflict/,
  );
  await assert.rejects(
    delivery.create(
      'store_a',
      'sandbox',
      { ...input, id: 'wrong_account' },
      { ...adapter, accountRef: 'other' },
    ),
    /carrier_quotes_not_connected/,
  );
  await assert.rejects(
    delivery.create('store_a', 'sandbox', { ...input, id: undefined }, adapter),
    (error) => error.code === 'invalid_delivery_quote_id' && error.status === 400,
  );
  db.close();
});

test('PLN shipping keeps EUR settlement, carrier value and packed-order booking limits separate', async (t) => {
  const db = new NodeDatabase();
  t.after(() => db.close());
  db.migrate();
  const service = new CommerceService(db);
  const exchange = {
    plnPerEurTenThousandths: 44673,
    effectiveDate: '2026-11-27',
    table: '231/A/NBP/2026',
  };
  const config = {
    ...fixtureStore(),
    requireCustomer: true,
    shippingAccountRef: 'carrier_fixture',
    dispatch: {
      name: 'Sender Example',
      line1: 'Test g. 1',
      city: 'Vilnius',
      country: 'LT',
      postalCode: '02211',
      phone: '+37060000000',
      email: 'sender@example.test',
      isCompany: false,
    },
    automationPolicy: { autoPrepareIndividualShipments: true, maxCarrierSubsidyMinor: 0 },
  };
  const market = config.markets.find((m) => m.country === 'PL');
  market.carrierExchange = exchange;
  market.delivery = [
    {
      id: 'door',
      kind: 'door',
      amount: 0,
      pricing: 'carrier',
      serviceIds: ['414'],
      label: 'Kurier Economy',
    },
  ];
  const products = fixtureProducts().map((p) =>
    p.sku === 'couple' ? { ...p, prices: { ...p.prices, PL: 14295 } } : p,
  );
  await service.provisionStore(config, products);
  const input = {
    ...cart(),
    country: 'PL',
    currency: 'PLN',
    deliveryId: 'door',
    customer: {
      name: 'Testowy Odbiorca',
      email: 'buyer@example.test',
      phone: '+48600000000',
      address: { country: 'PL', line1: 'Testowa 1', city: 'Warszawa', postalCode: '00-001' },
    },
  };
  const quotes = [];
  let fee = 1243;
  const read = {
    environment: 'sandbox',
    accountRef: 'carrier_fixture',
    provider: 'sendparcel',
    quote: async (query) => {
      quotes.push(query);
      return [{ serviceId: '414', name: 'Economy Ofisas-Kurjeris', amount: fee, currency: 'EUR' }];
    },
  };
  const buyer = new BuyerDeliveryQuotes(service);
  const offered = await buyer.create(config.id, 'sandbox', { ...input, id: 'pl_quote' }, read);
  assert.equal(quotes[0].currency, 'EUR');
  assert.equal(quotes[0].value, 3200);
  assert.equal(offered.amount, 5553);
  assert.equal(offered.currency, 'PLN');
  assert.equal(offered.label, 'Kurier Economy');
  const start = { ...input, deliveryQuoteId: offered.id };
  const order = (await service.createOrder(config.id, 'sandbox', start, key(11))).order;
  assert.equal(order.amount, 19848);
  assert.deepEqual(order.snapshot.carrierExchange, exchange);
  await service.checkout(config.id, 'sandbox', order.id, fakeCheckout);
  const pending = await service.getOrder(config.id, 'sandbox', order.id);
  const secret = 'fixture-pl-webhook-secret';
  const stripe = new StripeCheckoutAdapter({
    environment: 'sandbox',
    accountRef: config.id + '_sandbox',
    webhookSecret: secret,
    client: { webhooks: Stripe.webhooks },
  });
  const payload = JSON.stringify({
    id: 'evt_pl_fixture',
    livemode: false,
    type: 'checkout.session.completed',
    data: {
      object: {
        id: pending.checkout_id,
        currency: 'pln',
        amount_total: 19848,
        payment_status: 'paid',
        payment_intent: 'pi_pl_fixture',
        metadata: { environment: 'sandbox', store_id: config.id, order_id: order.id },
      },
    },
  });
  const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret });
  const paid = await stripe.verifyEvent(payload, signature);
  await service.acceptPayment(config.id, 'sandbox', paid);

  const newConfig = structuredClone(config);
  newConfig.markets.find((m) => m.country === 'PL').carrierExchange.plnPerEurTenThousandths = 47000;
  await service
    .stmt('UPDATE stores SET config_json=? WHERE id=?', JSON.stringify(newConfig), config.id)
    .run();
  await assert.rejects(service.quote(config.id, 'sandbox', start), /delivery_quote_conflict/);
  await service.stmt("UPDATE orders SET fulfillment_state='ready' WHERE id=?", order.id).run();
  const automation = new ShippingAutomation(service, {
    shippingReadAdapters: { [config.id]: read },
  });
  fee = 1244;
  await assert.rejects(
    automation.preparePacked(config.id, 'sandbox', order.id),
    /automatic_shipping_cost_exceeded/,
  );
  const ops = new ShippingOperations(service);
  fee = 1243;
  const planId = 'auto_' + order.id;
  const operatorQuote = await ops.quote(
    config.id,
    'sandbox',
    planId,
    { id: 'operator_quote' },
    read,
    'operator',
  );
  assert.equal(quotes.at(-1).value, 3200);
  const plan = operatorQuote.record.payload;
  assert.equal(plan.offers[0].currency, 'EUR');
  const blobs = new Map();
  const shipments = new ShipmentCommands(service, {
    put: async (key, bytes) => blobs.set(key, bytes),
    get: async (key) => blobs.get(key),
  });
  const { command } = await shipments.prepare(
    config.id,
    'sandbox',
    order.id,
    {
      id: 'pl_order_shipment',
      planId,
      quoteId: 'operator_quote',
      serviceId: '414',
      maxCost: 1243,
    },
    'operator',
  );
  assert.equal(command.payload.currency, 'EUR');
  assert.equal(command.payload.value, 3200);
  assert.equal(command.payload.quoteAmount, 1243);
  assert.equal((await service.getOrder(config.id, 'sandbox', order.id)).currency, 'PLN');
  const label = await PDFDocument.create();
  label.addPage([283.46, 425.2]).drawText('TEST ONLY - PL courier label');
  const labelBytes = await label.save();
  let booking;
  const adapter = {
    ...read,
    supportsBooking: true,
    supportsIdempotentCreate: false,
    costCeilingGuaranteed: true,
    validateCost: async (input) => input.currency === 'EUR' && input.maxCost === 1243,
    createBooking: async (input) => {
      assert.equal(input.recipient.country, 'PL');
      assert.equal(input.serviceId, '414');
      booking = { id: 'test_pl_shipment', tracking: 'TESTPL', recipient: input.recipient };
      return booking;
    },
    verifyBooking: async (input, fact) => fact.recipient.country === input.recipient.country,
    bookingInformation: async () => booking,
    documents: async () => [{ bytes: labelBytes, kind: 'label', providerFilename: 'test.pdf' }],
    tracking: async () => [],
  };
  const registration = await shipments.execute(
    config.id,
    'sandbox',
    command.id,
    adapter,
    'operator',
  );
  assert.equal(registration.command.state, 'registered');
  const documents = await shipments.refresh(config.id, 'sandbox', command.id, adapter, 'operator');
  assert.equal(documents.labelsAvailable, true);
  assert.equal(documents.documents[0].kind, 'label');
  assert.equal((await PDFDocument.load([...blobs.values()][0])).getPageCount(), 1);

  const repriced = await buyer.create(config.id, 'sandbox', { ...input, id: 'pl_repriced' }, read);
  assert.equal(repriced.amount, 5842);
  newConfig.markets.find((m) => m.country === 'PL').delivery[0].customerFlatAmount = 5990;
  await service
    .stmt('UPDATE stores SET config_json=? WHERE id=?', JSON.stringify(newConfig), config.id)
    .run();
  await assert.rejects(
    service.quote(config.id, 'sandbox', { ...input, deliveryQuoteId: repriced.id }),
    /delivery_quote_conflict/,
  );
  const fixed = await buyer.create(config.id, 'sandbox', { ...input, id: 'pl_fixed' }, read);
  assert.equal(quotes.at(-1).currency, 'EUR');
  assert.equal(fixed.amount, 5990);
  assert.equal(fixed.currency, 'PLN');
  const fixedQuote = await service.quote(config.id, 'sandbox', {
    ...input,
    deliveryQuoteId: fixed.id,
  });
  assert.equal(fixedQuote.delivery.amount, 5990);
});
