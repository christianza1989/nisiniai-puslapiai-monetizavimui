import {
  requireValue,
  integer,
  digest,
  canonical,
  CommerceError,
  convertCarrierMinor,
} from './validation.mjs';
import { ShippingOperations } from './shipping.mjs';
import { ShipmentCommands, completeSender } from './shipment-commands.mjs';
import { planParcels } from './parcels.mjs';
export class ShippingAutomation {
  constructor(service, options = {}) {
    this.s = service;
    this.options = options;
  }
  async preparePacked(store, env, orderId) {
    const config = await this.s.store(store, env),
      policy = config.automationPolicy;
    if (policy?.autoPrepareIndividualShipments !== true) return { skipped: true };
    const order = await this.s.getOrder(store, env, orderId);
    if (
      order.payment_state !== 'paid' ||
      order.stock_state !== 'allocated' ||
      order.fulfillment_state !== 'ready'
    )
      return { skipped: true };
    // An operator's own plan/command/cancellation wins; never replace it.
    if (
      await this.s.one(
        'SELECT id FROM shipment_commands WHERE store_id=? AND order_id=?',
        store,
        orderId,
      )
    )
      return { skipped: true };
    const planId = 'auto_' + orderId;
    if (
      await this.s.one(
        'SELECT id FROM shipping_plans WHERE store_id=? AND order_id=? AND id!=?',
        store,
        orderId,
        planId,
      )
    )
      return { skipped: true, manualPlan: true };
    requireValue(
      completeSender(config.dispatch) && typeof config.dispatch.isCompany === 'boolean',
      'shipment_sender_incomplete',
      409,
    );
    const method = config.markets
      .find((m) => m.country === order.snapshot.country)
      ?.delivery.find((d) => d.id === order.snapshot.delivery.id);
    const serviceId = order.snapshot.delivery.providerServiceId || method?.serviceIds?.[0];
    requireValue(
      serviceId && method?.enabled !== false && method?.serviceIds?.includes(serviceId),
      'automatic_shipping_service_missing',
      409,
    );
    const subsidy = policy.maxCarrierSubsidyMinor ?? 0;
    requireValue(integer(subsidy, 0, 50000), 'automatic_shipping_budget_invalid');
    const maxCost =
      convertCarrierMinor(
        order.snapshot.delivery.amount,
        order.currency,
        order.snapshot.carrierExchange,
      ) + subsidy;
    const read = this.options.shippingReadAdapters?.[store];
    requireValue(
      read && read.accountRef === config.shippingAccountRef && read.environment === env,
      'shipping_quotes_not_connected',
      503,
    );
    const dispatch = order.snapshot.delivery.dispatch || config.dispatch;
    const actor = 'commerce_automation',
      originId = 'dispatch_' + (await digest(canonical(dispatch))).slice(0, 64);
    const ops = new ShippingOperations(this.s);
    await ops.origin(
      store,
      env,
      {
        ...dispatch,
        id: originId,
        reason: 'Configured dispatch for automatic individual parcels',
      },
      actor,
    );
    await ops.prepare(
      store,
      env,
      orderId,
      {
        id: planId,
        originId,
        mode: 'individual',
        recipientIsCompany: order.snapshot.customer.isCompany === true,
      },
      actor,
    );
    // The seller explicitly reviews each extra parcel's own carrier cost.
    // A single customer delivery payment is not an unlimited booking budget.
    const manualParcels =
      planParcels(order, { mode: 'individual' }).parcels.length > 1 &&
      (method.customerCharge === 'single_parcel' ||
        method.kind === 'locker' ||
        Boolean(dispatch.locker));
    if (manualParcels || maxCost === 0)
      return { skipped: true, manualParcels, manualBudget: maxCost === 0, planId };
    requireValue(integer(maxCost, 1), 'automatic_shipping_budget_invalid', 409);
    const quoteId = 'autoq_' + orderId + '_' + Math.floor(this.s.now() / 60000);
    const quote = await ops.quote(store, env, planId, { id: quoteId }, read, actor);
    requireValue(
      quote.record.payload.offers.some((o) => o.serviceId === serviceId && o.amount <= maxCost),
      'automatic_shipping_cost_exceeded',
      409,
    );
    return new ShipmentCommands(this.s, this.options.privateStorage).prepare(
      store,
      env,
      orderId,
      { id: 'auto_' + orderId, planId, quoteId, serviceId, maxCost },
      actor,
    );
  }
  async collectRegistered(store, env, orderId) {
    const config = await this.s.store(store, env);
    if (config.automationPolicy?.autoCollectShipmentDocuments !== true) return { skipped: true };
    const commands = await this.s.rows(
      "SELECT id FROM shipment_commands WHERE store_id=? AND order_id=? AND provider_id IS NOT NULL AND state IN ('registered','unknown','review') ORDER BY parcel_index,id LIMIT 100",
      store,
      orderId,
    );
    if (!commands.length) return { skipped: true }; // Legacy or unmatched carrier fact requires operator review.
    const adapter = this.options.shippingAdapters?.[store];
    requireValue(adapter, 'shipping_not_connected', 503);
    const results = [];
    for (const command of commands)
      results.push(
        await new ShipmentCommands(this.s, this.options.privateStorage).refresh(
          store,
          env,
          command.id,
          adapter,
          'commerce_automation',
        ),
      );
    // Registration can precede labels by several provider processing cycles.
    // Keep the durable event waiting; never submit a replacement shipment.
    if (results.some((r) => r.requiresReview))
      throw new CommerceError('carrier_booking_requires_review', 409);
    if (results.some((r) => r.pending || !r.labelsAvailable))
      throw new CommerceError('carrier_documents_pending', 409);
    return results.length === 1 ? results[0] : { results, labelsAvailable: true };
  }
}
