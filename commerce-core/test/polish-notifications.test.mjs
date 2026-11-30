import test from 'node:test';
import assert from 'node:assert/strict';
import { NodeDatabase } from '../src/node-db.mjs';
import { CommerceService } from '../src/service.mjs';
import { CommerceJobs } from '../src/jobs.mjs';
import { CustomerNotifications } from '../src/notifications.mjs';
import { ProductReviews } from '../src/reviews.mjs';
import { cart, fixtureProducts, fixtureStore, key } from './fixtures.mjs';

async function setup(t, reviewFormUrl) {
  const db = new NodeDatabase();
  db.migrate();
  t.after(() => db.close());
  const service = new CommerceService(db);
  const config = fixtureStore();
  config.hosts.push('sklep.example');
  if (reviewFormUrl)
    config.markets.find((market) => market.country === 'PL').reviewFormUrl = reviewFormUrl;
  await service.provisionStore(config, fixtureProducts());
  const reviews = new ProductReviews(service);
  await reviews.saveSettings(
    'store_a',
    'sandbox',
    {
      version: 0,
      enabled: true,
      delayDays: 30,
      origin: 'https://store-a.example',
    },
    'owner',
  );
  const order = (
    await service.createOrder(
      'store_a',
      'sandbox',
      {
        ...cart(),
        country: 'PL',
        currency: 'PLN',
        customer: {
          name: 'Jan Testowy',
          email: 'fixture@example.test',
          phone: '+48500100200',
          address: { country: 'PL', line1: 'Testowa 1', city: 'Warszawa', postalCode: '00-001' },
        },
      },
      key(1),
    )
  ).order;
  return { service, order, reviews, notifications: new CustomerNotifications(service) };
}

test('all five ordinary Polish outbox events select Polish and use the order currency', async (t) => {
  const { service, order, notifications } = await setup(t);
  const jobs = new CommerceJobs(service);
  const kinds = {
    OrderPlaced: 'Zamówienie zapisane',
    PaymentConfirmed: 'Płatność potwierdzona',
    RefundConfirmed: 'Zwrot pieniędzy potwierdzony',
    ShipmentRegistered: 'Przesyłka zarejestrowana',
    WithdrawalRequested: 'Otrzymaliśmy zgłoszenie odstąpienia',
  };
  for (const [kind, subject] of Object.entries(kinds)) {
    const id = 'fixture_' + kind;
    await jobs.notification('store_a', 'sandbox', { kind, id, aggregate_id: order.id });
    const { message } = await notifications.preview('store_a', 'sandbox', id);
    assert.ok(message.subject.endsWith(subject));
    assert.match(message.text, /Numer zamówienia/);
    assert.match(message.text, /149,00\s*zł/);
  }
});

for (const form of [undefined, 'https://sklep.example/napisz-opinie']) {
  test(
    'Polish access and invitation use complete Polish mail and the verified form ' +
      (form || 'fallback'),
    async (t) => {
      const { service, order, reviews, notifications } = await setup(t, form);
      const token = 'rv1_' + 'a'.repeat(64);
      for (const kind of ['ReviewAccess', 'ReviewInvitation']) {
        const event = 'fixture_' + kind;
        await reviews.queueMail(
          'store_a',
          'sandbox',
          { order, token, id: 'fixture-grant' },
          kind,
          event,
        );
        const row = await service.one(
          'SELECT payload_json FROM customer_notifications WHERE event_id=?',
          event,
        );
        const payload = JSON.parse(row.payload_json);
        assert.equal(payload.language, 'pl');
        const destination = form || 'https://store-a.example/atsiliepimas';
        assert.equal(payload.reviewUrl, destination + '#token=' + token);
        assert.equal(payload.stopUrl, destination + '#stop=' + token);
        const { message } = await notifications.preview('store_a', 'sandbox', event);
        assert.match(message.html, /<html lang="pl">/);
        assert.match(message.subject, /opini/i);
        assert.match(message.text, /Wystaw opinię/);
        assert.match(message.html, /Zrezygnuj z zaproszeń/);
        const languageNotice = 'Formularz otworzy się w języku litewskim.';
        assert.equal(message.text.includes(languageNotice), !form);
        assert.equal(message.html.includes(languageNotice), !form);
        assert.doesNotMatch(message.text + message.html, /Užsakymas|Atsisakyti|Pagalba|Parduotuvė/);
      }
    },
  );
}

test('Polish review form must be on an approved HTTPS store host', async (t) => {
  for (const invalid of [
    'https://unrelated.example/napisz-opinie',
    'http://sklep.example/napisz-opinie',
    'https://sklep.example/napisz-opinie?target=bad',
    'https://sklep.example/wrong',
  ]) {
    await assert.rejects(() => setup(t, invalid), /invalid_review_form/);
  }
});

test('pending legacy Polish review mails are localized without rewriting saved commands', async (t) => {
  const { service, order, reviews, notifications } = await setup(t);
  const event = 'legacy_fixture';
  // Reproduce the old producer's Lithuanian payload for the actual Polish fixture order.
  const legacyView = { ...order, snapshot: { ...order.snapshot, country: 'LT' } };
  await reviews.queueMail(
    'store_a',
    'sandbox',
    { order: legacyView, token: 'rv1_' + 'b'.repeat(64), id: 'old-grant' },
    'ReviewAccess',
    event,
  );
  assert.match(
    (await notifications.preview('store_a', 'sandbox', event)).message.html,
    /<html lang="pl">/,
  );
  const historical = { subject: 'Originalus neišverstas laiškas' };
  await service
    .stmt(
      'INSERT INTO notification_commands VALUES(?,?,?,?,?,?)',
      'store_a',
      event,
      'core_mail',
      JSON.stringify(historical),
      'immutable',
      service.now(),
    )
    .run();
  assert.deepEqual((await notifications.preview('store_a', 'sandbox', event)).message, historical);
});
