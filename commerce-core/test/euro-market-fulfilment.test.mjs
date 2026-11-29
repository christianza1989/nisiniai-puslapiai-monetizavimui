import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import Stripe from 'stripe';
import { BuyerDeliveryQuotes } from '../src/buyer-delivery.mjs';
import { NodeDatabase } from '../src/node-db.mjs';
import { CommerceService } from '../src/service.mjs';
import { ShipmentCommands } from '../src/shipment-commands.mjs';
import { ShippingOperations } from '../src/shipping.mjs';
import { StripeCheckoutAdapter } from '../src/stripe-adapter.mjs';
import { cart, fixtureProducts, fixtureStore, key } from './fixtures.mjs';

const scenarios = [
  {
    country: 'LV',
    locale: 'lv',
    city: 'Rīga',
    postalCode: 'LV-1050',
    phone: '+37120000000',
    courier: 'unisend',
    amount: 312,
    productAmount: 3200,
    locker: true,
    dropOff: true,
  },
  {
    country: 'EE',
    locale: 'et',
    city: 'Tallinn',
    postalCode: '10111',
    phone: '+37251234567',
    courier: 'unisend',
    amount: 379,
    productAmount: 3200,
    locker: true,
    dropOff: true,
  },
  {
    country: 'DE',
    locale: 'de',
    city: 'Berlin',
    postalCode: '10115',
    phone: '+4915112345678',
    courier: 'economy',
    amount: 690,
    productAmount: 4490,
  },
  {
    country: 'AT',
    locale: 'de',
    city: 'Wien',
    postalCode: '1010',
    phone: '+436601234567',
    courier: 'dpd',
    amount: 1390,
    productAmount: 4490,
    locker: true,
    dropOff: true,
  },
];

test('EUR markets retain localized checkout, delivery and label data through payment and fulfilment', async (t) => {
  const db = new NodeDatabase();
  t.after(() => db.close());
  db.migrate();
  const service = new CommerceService(db);
  const origin = {
    id: 'origin',
    name: 'Fixture Merchant',
    country: 'LT',
    line1: 'Test g. 1',
    city: 'Vilnius',
    postalCode: '02211',
    phone: '+37060000000',
    email: 'sender@example.test',
    isCompany: false,
  };
  const config = {
    ...fixtureStore(),
    hosts: [
      ...fixtureStore().hosts,
      ...scenarios.map(({ country }) => country.toLowerCase() + '.example'),
    ],
    requireCustomer: true,
    requireTerms: true,
    requireQuote: true,
    shippingAccountRef: 'carrier_fixture',
    dispatch: origin,
    dispatchLockers: Object.fromEntries(
      scenarios
        .filter((s) => s.dropOff)
        .map(({ courier }) => [
          courier,
          {
            id: courier + '_lt',
            providerId: courier + '-LT-fixture',
            courier,
            country: 'LT',
            label: 'Fixture dispatch locker',
            address: origin.line1,
            city: origin.city,
            postalCode: origin.postalCode,
          },
        ]),
    ),
    markets: scenarios.map((s) => {
      const host = 'https://' + s.country.toLowerCase() + '.example';
      return {
        country: s.country,
        currency: 'EUR',
        policyVersion: 'fixture_' + s.country.toLowerCase(),
        checkout: {
          locale: s.locale,
          successUrl: host + '/order-status',
          cancelUrl: host + '/cart',
        },
        delivery: [
          {
            id: s.courier,
            courier: s.courier,
            amount: s.amount,
            customerFlatAmount: s.amount,
            label: 'Fixture ' + s.courier,
            kind: s.locker ? 'locker' : 'door',
            pricing: 'carrier',
            serviceIds: ['42'],
            ...(s.dropOff ? { senderMode: 'locker', maxParcels: 1 } : {}),
            ...(s.locker
              ? {
                  lockers: [
                    {
                      id: s.courier + '_recipient',
                      providerId: s.courier + '-recipient-fixture',
                      courier: s.courier,
                      country: s.country,
                      label: 'Fixture recipient locker',
                      address: 'Fixture 2',
                      city: s.city,
                      postalCode: s.postalCode,
                    },
                  ],
                }
              : {}),
          },
        ],
      };
    }),
  };
  const products = fixtureProducts(25).map((p) => ({
    ...p,
    prices: Object.fromEntries(scenarios.map((s) => [s.country, s.productAmount])),
  }));
  await service.provisionStore(config, products);
  const buyer = new BuyerDeliveryQuotes(service);
  const shipping = new ShippingOperations(service);
  await shipping.origin(config.id, 'sandbox', { ...origin, reason: 'Fixture only' }, 'operator');
  const storage = new Map();
  const shipments = new ShipmentCommands(service, {
    put: async (k, bytes) => storage.set(k, bytes),
    get: async (k) => storage.get(k),
  });
  for (const [index, scenario] of scenarios.entries()) {
    await t.test(scenario.country, async () => {
      const {
        country,
        locale,
        courier,
        city,
        postalCode,
        phone,
        amount,
        productAmount,
        locker,
        dropOff,
      } = scenario;
      const market = config.markets[index];
      const testId = country.toLowerCase();
      const request = {
        ...cart(),
        country,
        deliveryId: courier,
        customer: {
          name: 'Fixture Buyer',
          phone,
          email: 'buyer@example.test',
          ...(locker ? { lockerId: courier + '_recipient' } : {}),
          address: { country, postalCode, city, line1: 'Fixture 2' },
        },
      };
      let booking;
      let bookingCount = 0;
      const carrierAmount = amount + 200;
      const label = await PDFDocument.create();
      label.addPage([283.46, 425.2]).drawText('TEST ONLY ' + country);
      const pdf = await label.save();
      const adapter = {
        environment: 'sandbox',
        accountRef: 'carrier_fixture',
        provider: 'sendparcel',
        supportsBooking: true,
        supportsIdempotentCreate: false,
        costCeilingGuaranteed: true,
        quote: async (input) => {
          assert.equal(input.recipient.country, country);
          assert.equal(input.currency, 'EUR');
          return [
            {
              serviceId: '42',
              name: 'Fixture quote',
              amount: carrierAmount,
              currency: 'EUR',
              ...(dropOff
                ? {
                    senderAddressType: courier.toUpperCase(),
                    recipientAddressType: courier.toUpperCase(),
                  }
                : {}),
            },
          ];
        },
        validateCost: async (input) => input.currency === 'EUR' && input.maxCost === carrierAmount,
        createBooking: async (input) => {
          assert.equal(input.recipient.country, country);
          assert.equal(
            input.recipient.locker?.providerId,
            locker ? courier + '-recipient-fixture' : undefined,
          );
          if (dropOff) assert.equal(input.sender.locker?.providerId, courier + '-LT-fixture');
          bookingCount++;
          booking = {
            id: 'fixture_shipment_' + testId,
            tracking: 'FIXTURE' + country,
            recipient: input.recipient,
          };
          return booking;
        },
        verifyBooking: async (input, fact) => fact.recipient.country === input.recipient.country,
        bookingInformation: async () => booking,
        documents: async () => [
          { bytes: pdf, kind: 'label', providerFilename: 'test-' + testId + '.pdf' },
        ],
        tracking: async () => [],
      };
      if (locker) {
        await assert.rejects(
          buyer.create(
            config.id,
            'sandbox',
            {
              ...request,
              id: 'invalid_' + testId,
              customer: { ...request.customer, lockerId: 'foreign_locker' },
            },
            adapter,
          ),
          /locker_not_enabled/,
        );
      }
      const offer = await buyer.create(
        config.id,
        'sandbox',
        { ...request, id: 'rate_' + testId },
        adapter,
      );
      assert.equal(offer.amount, amount);
      assert.equal(offer.label, market.delivery[0].label);
      const priced = { ...request, deliveryQuoteId: offer.id };
      const quote = await service.quote(config.id, 'sandbox', priced);
      assert.equal(quote.amount, productAmount + amount);
      if (!locker) {
        await assert.rejects(
          service.createOrder(
            config.id,
            'sandbox',
            {
              ...priced,
              quoteHash: quote.quoteHash,
              acceptedPolicyVersion: market.policyVersion,
              customer: {
                ...request.customer,
                address: { ...request.customer.address, postalCode: '1010' },
              },
            },
            key(index),
          ),
          /invalid_postal_code/,
        );
      }
      const { order } = await service.createOrder(
        config.id,
        'sandbox',
        {
          ...priced,
          quoteHash: quote.quoteHash,
          acceptedPolicyVersion: market.policyVersion,
        },
        key(index),
      );
      const secret = 'fixture-eur-market-webhook';
      const sessionId = 'cs_test_' + testId;
      const payment = new StripeCheckoutAdapter({
        environment: 'sandbox',
        accountRef: config.paymentAccountRef,
        webhookSecret: secret,
        client: {
          webhooks: Stripe.webhooks,
          checkout: {
            sessions: {
              create: async (params) => {
                assert.equal(params.locale, locale);
                assert.equal(params.success_url, market.checkout.successUrl);
                assert.equal(params.cancel_url, market.checkout.cancelUrl);
                assert.equal(
                  params.line_items.reduce(
                    (sum, line) => sum + line.price_data.unit_amount * line.quantity,
                    0,
                  ),
                  quote.amount,
                );
                return { id: sessionId, url: 'https://checkout.stripe.test/session/' + testId };
              },
            },
          },
        },
      });
      await service.checkout(config.id, 'sandbox', order.id, payment);
      const payload = JSON.stringify({
        id: 'evt_fixture_' + testId,
        livemode: false,
        type: 'checkout.session.completed',
        data: {
          object: {
            id: sessionId,
            amount_total: quote.amount,
            currency: 'eur',
            payment_status: 'paid',
            payment_intent: 'pi_fixture_' + testId,
            metadata: { environment: 'sandbox', store_id: config.id, order_id: order.id },
          },
        },
      });
      const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret });
      const event = await payment.verifyEvent(payload, signature);
      await service.acceptPayment(config.id, 'sandbox', event);
      await service.acceptPayment(config.id, 'sandbox', event);
      await service.markPacked(config.id, 'sandbox', order.id);
      const planId = 'plan_' + testId;
      const quoteId = 'quote_' + testId;
      const originId = dropOff ? 'origin_' + testId : origin.id;
      if (dropOff)
        await shipping.origin(
          config.id,
          'sandbox',
          {
            ...origin,
            id: originId,
            reason: 'Fixture only',
            locker: config.dispatchLockers[courier],
          },
          'operator',
        );
      await shipping.prepare(
        config.id,
        'sandbox',
        order.id,
        {
          id: planId,
          originId,
          recipientIsCompany: false,
          mode: 'individual',
        },
        'operator',
      );
      await shipping.quote(config.id, 'sandbox', planId, { id: quoteId }, adapter, 'operator');
      const command = await shipments.prepare(
        config.id,
        'sandbox',
        order.id,
        {
          id: 'ship_' + testId,
          planId,
          quoteId,
          serviceId: '42',
          maxCost: carrierAmount,
        },
        'operator',
      );
      const registered = await shipments.execute(
        config.id,
        'sandbox',
        command.command.id,
        adapter,
        'operator',
      );
      assert.equal(registered.command.state, 'registered');
      const documents = await shipments.refresh(
        config.id,
        'sandbox',
        command.command.id,
        adapter,
        'operator',
      );
      assert.equal(bookingCount, 1);
      assert.equal(documents.labelsAvailable, true);
      assert.equal(documents.documents[0].kind, 'label');
      assert.equal(
        (await service.getOrder(config.id, 'sandbox', order.id)).fulfillment_state,
        'labelled',
      );
    });
  }
  assert.equal(storage.size, scenarios.length);
});
