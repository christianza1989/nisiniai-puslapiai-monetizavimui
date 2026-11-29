import {
  requireValue,
  identifier,
  integer,
  canonical,
  digest,
  convertCarrierMinor,
} from './validation.mjs';
import { planParcels, shipmentPart } from './parcels.mjs';
import { Backoffice } from './backoffice.mjs';
import { requireOperation } from './admission.mjs';

const text = (value, min, max) =>
  typeof value === 'string' &&
  value.trim().length >= min &&
  value.trim().length <= max &&
  !/[\x00-\x1f\x7f]/.test(value);
const view = (row) =>
  row && { ...row, payload: JSON.parse(row.payload_json), payload_json: undefined };
const couriers = ['dpd', 'posti', 'unisend', 'novaPost', 'omniva', 'venipak'];
export class ShippingOperations {
  constructor(service) {
    this.s = service;
    this.records = new Backoffice(service);
  }
  async guard(store, env, actor) {
    const config = await this.s.store(store, env);
    requireOperation(config, env, 'shipping_not_admitted');
    if (actor !== undefined) requireValue(identifier(actor), 'operator_identity_required', 403);
    return config;
  }
  // Read-only diagnostic: expose only booleans for one already configured
  // service. Never return provider credentials, admission details or lists.
  async bookingCapability(store, env, input, adapter, actor) {
    const config = await this.guard(store, env, actor);
    requireValue(
      input &&
        /^[A-Z]{2}$/.test(input.country) &&
        identifier(input.deliveryId) &&
        typeof input.serviceId === 'string' &&
        /^[1-9][0-9]{0,11}$/.test(input.serviceId),
      'invalid_shipping_capability',
    );
    const markets = config.markets.filter(
      (market) => market.country === input.country && market.checkoutEnabled !== false,
    );
    const methods =
      markets.length === 1
        ? markets[0].delivery.filter(
            (method) =>
              method.id === input.deliveryId &&
              method.enabled !== false &&
              method.pricing === 'carrier' &&
              method.serviceIds?.includes(input.serviceId),
          )
        : [];
    requireValue(methods.length === 1, 'shipping_capability_not_configured', 404);
    const method = methods[0];
    const connected =
      adapter?.environment === env &&
      adapter.provider === 'sendparcel' &&
      adapter.accountRef === config.shippingAccountRef &&
      adapter.supportsBooking === true &&
      adapter.admission?.approved === true;
    const admission = connected ? adapter.admission : undefined;
    const field =
      method.kind === 'locker' ? admission?.lockerBindings?.[method.courier] : undefined;
    const verifiedField =
      method.kind === 'locker' ? admission?.lockerVerificationFields?.[method.courier] : undefined;
    return {
      bookingConnected: Boolean(connected),
      serviceAdmitted: Boolean(
        connected &&
        Array.isArray(admission?.serviceIds) &&
        admission.serviceIds.includes(input.serviceId),
      ),
      lockerBindingReady:
        method.kind === 'locker'
          ? Boolean(field && field === verifiedField && ['address2', 'terminalid'].includes(field))
          : null,
      lockerUsesTerminalId:
        method.kind === 'locker' ? field === 'terminalid' && verifiedField === 'terminalid' : null,
    };
  }
  async diagnosticLockers(store, env, courier, query, adapter, actor) {
    const config = await this.guard(store, env, actor);
    requireValue(
      ['dpd', 'unisend'].includes(courier) && text(query, 2, 80),
      'invalid_locker_search',
    );
    requireValue(
      adapter?.environment === env &&
        adapter.provider === 'sendparcel' &&
        adapter.accountRef === config.shippingAccountRef &&
        typeof adapter.lockers === 'function',
      'carrier_quotes_not_connected',
      503,
    );
    const lockers = await adapter.lockers('LT', courier);
    requireValue(Array.isArray(lockers) && lockers.length <= 2000, 'carrier_locker_invalid', 502);
    const normalize = (value) =>
      value
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLocaleLowerCase('lt');
    const term = normalize(query.trim());
    const matches = lockers.filter(
      (locker) =>
        identifier(locker.id) &&
        locker.country === 'LT' &&
        locker.carrier === courier &&
        text(locker.name, 1, 200) &&
        text(locker.address, 2, 150) &&
        text(locker.city, 1, 100) &&
        text(locker.postalCode, 2, 20) &&
        (locker.carrierLockerId === null || text(locker.carrierLockerId, 1, 100)) &&
        normalize([locker.name, locker.address, locker.city, locker.postalCode].join(' ')).includes(
          term,
        ),
    );
    return {
      truncated: matches.length > 30,
      lockers: matches.slice(0, 30).map((locker) => ({
        id: locker.id,
        name: locker.name,
        address: locker.address,
        city: locker.city,
        postalCode: locker.postalCode,
        carrierLockerId: locker.carrierLockerId,
      })),
    };
  }
  async eligible(store, env, id) {
    const order = await this.s.getOrder(store, env, id);
    requireValue(
      order.payment_state === 'paid' &&
        order.stock_state === 'allocated' &&
        ['pending', 'ready'].includes(order.fulfillment_state),
      'shipping_plan_not_allowed',
      409,
    );
    requireValue(order.snapshot.customer?.address, 'shipment_customer_missing', 409);
    return order;
  }
  async insert(store, table, input, actor, event, extraColumns = [], extraValues = []) {
    const requestHash = await digest(canonical(input.request));
    const columns = [
      'store_id',
      'id',
      ...extraColumns,
      'payload_hash',
      'payload_json',
      'actor_ref',
      'created_at',
    ];
    const result = await this.records.immutableInsert(
      store,
      table,
      input.id,
      requestHash,
      `INSERT INTO ${table}(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`,
      [
        store,
        input.id,
        ...extraValues,
        requestHash,
        JSON.stringify(input.payload),
        actor,
        this.s.now(),
      ],
      actor,
      event,
    );
    return { record: view(result.record), replayed: result.replayed };
  }
  async prior(store, table, id, request) {
    const row = await this.s.one(`SELECT * FROM ${table} WHERE store_id=? AND id=?`, store, id);
    if (!row) return null;
    requireValue(row.payload_hash === (await digest(canonical(request))), 'record_conflict', 409);
    return { record: view(row), replayed: true };
  }
  async origin(store, env, input, actor) {
    await this.guard(store, env, actor);
    requireValue(
      input &&
        identifier(input.id) &&
        input.country === 'LT' &&
        text(input.city, 1, 100) &&
        /^(?:LT-)?\d{5}$/.test(input.postalCode) &&
        typeof input.isCompany === 'boolean' &&
        text(input.reason, 3, 200),
      'invalid_shipping_origin',
    );
    const p = {
      country: input.country,
      city: input.city.trim(),
      postalCode: input.postalCode.replace(/^LT-/, ''),
      isCompany: input.isCompany,
      reason: input.reason.trim(),
    };
    if (input.name !== undefined) {
      requireValue(
        text(input.name, 2, 120) &&
          text(input.line1, 2, 150) &&
          /^\+[1-9][0-9]{6,14}$/.test(input.phone) &&
          text(input.email, 3, 254) &&
          /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email),
        'invalid_shipping_origin',
      );
      Object.assign(p, {
        name: input.name.trim(),
        line1: input.line1.trim(),
        phone: input.phone,
        email: input.email.trim(),
        ...(input.companyCode ? { companyCode: input.companyCode } : {}),
      });
    }
    if (input.locker) {
      requireValue(
        identifier(input.locker.id) &&
          identifier(input.locker.courier) &&
          text(input.locker.providerId, 1, 100) &&
          input.locker.country === input.country &&
          text(input.locker.label, 1, 200),
        'invalid_shipping_origin',
      );
      p.locker = {
        id: input.locker.id,
        country: input.locker.country,
        courier: input.locker.courier,
        providerId: input.locker.providerId,
        label: input.locker.label,
      };
    }
    return this.insert(
      store,
      'shipping_origins',
      { id: input.id, request: p, payload: p },
      actor,
      'ShippingOriginDefined',
    );
  }
  async prepare(store, env, orderId, input, actor) {
    await this.guard(store, env, actor);
    requireValue(
      input &&
        identifier(input.id) &&
        identifier(input.originId) &&
        typeof input.recipientIsCompany === 'boolean',
      'invalid_shipping_plan',
    );
    const order = await this.s.getOrder(store, env, orderId);
    const origin = view(
      await this.s.one(
        'SELECT * FROM shipping_origins WHERE store_id=? AND id=?',
        store,
        input.originId,
      ),
    );
    requireValue(origin, 'shipping_origin_not_found', 404);
    if (order.snapshot.delivery.dispatch)
      requireValue(
        canonical(origin.payload.locker) === canonical(order.snapshot.delivery.dispatch.locker),
        'shipment_sender_locker_mismatch',
        409,
      );
    const packages = planParcels(order, input);
    const request = {
      orderId,
      originId: input.originId,
      recipientIsCompany: input.recipientIsCompany,
      ...packages,
    };
    const old = await this.prior(store, 'shipping_plans', input.id, request);
    if (old) return old;
    await this.eligible(store, env, orderId);
    return this.insert(
      store,
      'shipping_plans',
      {
        id: input.id,
        request,
        payload: {
          ...request,
          origin: origin.payload,
          recipient: {
            ...order.snapshot.customer.address,
            isCompany: input.recipientIsCompany,
            ...(order.snapshot.customer.locker ? { locker: order.snapshot.customer.locker } : {}),
          },
          value: order.amount - order.snapshot.delivery.amount,
          currency: order.currency,
          ...(order.snapshot.carrierExchange
            ? { carrierExchange: order.snapshot.carrierExchange }
            : {}),
        },
      },
      actor,
      'ShippingPlanPrepared',
      ['order_id', 'origin_id'],
      [orderId, input.originId],
    );
  }
  binding(adapter, env, method) {
    requireValue(
      adapter &&
        adapter.environment === env &&
        identifier(adapter.accountRef) &&
        identifier(adapter.provider) &&
        typeof adapter[method] === 'function',
      'carrier_quotes_not_connected',
      503,
    );
    return { provider: adapter.provider, accountRef: adapter.accountRef, environment: env };
  }
  async quote(store, env, planId, input, adapter, actor) {
    await this.guard(store, env, actor);
    requireValue(identifier(input?.id), 'invalid_shipping_quote');
    const binding = this.binding(adapter, env, 'quote');
    const request = {
      planId,
      ...binding,
      ...(input.parcelIndex !== undefined ? { parcelIndex: input.parcelIndex } : {}),
    };
    const old = await this.prior(store, 'shipping_quotes', input.id, request);
    if (old) return old;
    const plan = view(
      await this.s.one('SELECT * FROM shipping_plans WHERE store_id=? AND id=?', store, planId),
    );
    requireValue(plan, 'shipping_plan_not_found', 404);
    const order = await this.eligible(store, env, plan.order_id);
    const p = plan.payload;
    const part = shipmentPart(order, p, input.parcelIndex);
    if (p.recipient.locker || p.origin.locker)
      requireValue(part.parcels.length === 1, 'carrier_locker_parcel_limit', 409);
    requireValue(integer(p.value, 1), 'carrier_currency_not_supported', 409);
    const offers = await adapter.quote({
      sender: p.origin,
      recipient: p.recipient,
      parcels: part.parcels,
      value: Math.max(1, convertCarrierMinor(part.value, p.currency, p.carrierExchange)),
      currency: 'EUR',
    });
    requireValue(
      Array.isArray(offers) &&
        offers.length <= 500 &&
        offers.every(
          (o) =>
            identifier(o.serviceId) &&
            text(o.name, 1, 200) &&
            integer(o.amount, 1) &&
            o.currency === 'EUR',
        ),
      'carrier_offer_invalid',
      502,
    );
    if (order.snapshot.customer?.locker) {
      const expected = order.snapshot.delivery.providerServiceId;
      offers.splice(0, offers.length, ...offers.filter((o) => o.serviceId === expected));
    }
    const payload = {
      ...request,
      offers,
      quotedAt: this.s.now(),
      providerExpiresAt: null,
      bookingAvailable: false,
      purpose: 'operator_cost_estimate',
    };
    return this.insert(
      store,
      'shipping_quotes',
      { id: input.id, request, payload },
      actor,
      'ShippingCostQuoted',
      ['plan_id'],
      [planId],
    );
  }
  async lockers(store, env, input, adapter, actor) {
    const config = await this.guard(store, env, actor);
    requireValue(
      identifier(input?.id) &&
        config.markets.some((m) => m.country === input.country) &&
        couriers.includes(input.courier),
      'invalid_locker_search',
    );
    const request = {
      country: input.country,
      courier: input.courier,
      ...this.binding(adapter, env, 'lockers'),
    };
    const old = await this.prior(store, 'shipping_locker_snapshots', input.id, request);
    if (old) return old;
    const lockers = await adapter.lockers(input.country, input.courier);
    requireValue(
      Array.isArray(lockers) &&
        lockers.length <= 10000 &&
        lockers.every(
          (l) =>
            identifier(l.id) &&
            l.country === input.country &&
            text(l.name, 1, 200) &&
            text(l.address, 1, 200) &&
            text(l.postalCode, 1, 20),
        ) &&
        new Set(lockers.map((l) => l.id)).size === lockers.length,
      'carrier_locker_invalid',
      502,
    );
    return this.insert(
      store,
      'shipping_locker_snapshots',
      { id: input.id, request, payload: { ...request, lockers, receivedAt: this.s.now() } },
      actor,
      'ShippingLockersFetched',
    );
  }
  async detail(store, env, orderId) {
    await this.guard(store, env);
    await this.s.getOrder(store, env, orderId);
    return {
      origins: (
        await this.s.rows(
          'SELECT * FROM shipping_origins WHERE store_id=? ORDER BY created_at DESC,id DESC LIMIT 100',
          store,
        )
      ).map(view),
      plans: (
        await this.s.rows(
          'SELECT * FROM shipping_plans WHERE store_id=? AND order_id=? ORDER BY created_at DESC,id DESC LIMIT 30',
          store,
          orderId,
        )
      ).map(view),
      quotes: (
        await this.s.rows(
          'SELECT q.* FROM shipping_quotes q JOIN shipping_plans p ON q.store_id=p.store_id AND q.plan_id=p.id WHERE p.store_id=? AND p.order_id=? ORDER BY q.created_at DESC,q.id DESC LIMIT 30',
          store,
          orderId,
        )
      ).map(view),
      bookingAvailable: false,
    };
  }
}
