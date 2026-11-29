import { CatalogMedia } from './catalog-media.mjs';
import { Discounts } from './discounts.mjs';
import { CommerceError, requireValue, identifier } from './validation.mjs';
import { CommerceOperations } from './operations.mjs';
import { Backoffice } from './backoffice.mjs';
import { Wholesale } from './wholesale.mjs';
import { RefundCommands } from './refunds.mjs';
import { ShippingOperations } from './shipping.mjs';
import { PrivateFiles, limitedBytes } from './private-storage.mjs';
import { DocumentFiles } from './document-pdf.mjs';
import { ShipmentCommands } from './shipment-commands.mjs';
import { CommerceJobs } from './jobs.mjs';
import { documentPolicy } from './admission.mjs';
import { FinanceIO } from './finance-io.mjs';
import { CatalogOperations } from './catalog.mjs';
import { BuyerDeliveryQuotes } from './buyer-delivery.mjs';
import { ReturnOperations } from './returns.mjs';
import { CustomerNotifications } from './notifications.mjs';
import { PaymentDisputes } from './disputes.mjs';
import { FinishedStock } from './finished-stock.mjs';
import { CommerceAnalytics } from './analytics.mjs';
import { PaymentRecovery } from './payment-recovery.mjs';
import { ProductReviews } from './reviews.mjs';
import { prepareReviewImport, importReviews } from './review-import.mjs';
const json = (value, status = 200) =>
  Response.json(value, {
    status,
    headers: {
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
      'x-content-type-options': 'nosniff',
    },
  });
export async function boundedBody(request, max = 65536) {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      requireValue(size <= max, 'body_too_large', 413);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
export function createHandler({
  service,
  environment,
  paymentAdapters = {},
  shippingAdapters = {},
  shippingReadAdapters = {},
  notificationAdapters = {},
  analyticsAdapters = {},
  recoveryKeys = {},
  publicAbuseGuard,
  privateStorage,
  loadDocumentFont,
  operatorAuthorize,
  operatorSessions,
}) {
  const operations = new CommerceOperations(service);
  const analytics = new CommerceAnalytics(service, analyticsAdapters);
  const backoffice = new Backoffice(service);
  const finishedStock = new FinishedStock(service);
  const wholesale = new Wholesale(service, { shippingReadAdapters });
  const refunds = new RefundCommands(service);
  const shipping = new ShippingOperations(service);
  const files = new PrivateFiles(service, privateStorage);
  const documentFiles = new DocumentFiles(service, privateStorage, loadDocumentFont);
  const shipmentCommands = new ShipmentCommands(service, privateStorage);
  const jobs = new CommerceJobs(service, {
    privateStorage,
    loadDocumentFont,
    shippingAdapters,
    shippingReadAdapters,
    notificationAdapters,
    paymentAdapters,
    recoveryKeys,
  });
  const recovery = new PaymentRecovery(service, { recoveryKeys, paymentAdapters });
  const reviews = new ProductReviews(service, privateStorage);
  const notifications = new CustomerNotifications(service, notificationAdapters, {
    reminderCheck: (...args) => recovery.canRemind(...args),
    reviewCheck: (...args) => reviews.canInvite(...args),
  });
  const financeIO = new FinanceIO(service);
  const catalogOperations = new CatalogOperations(service);
  const catalogMedia = new CatalogMedia(service, privateStorage);
  const buyerDeliveryQuotes = new BuyerDeliveryQuotes(service);
  const returns = new ReturnOperations(service);
  const disputes = new PaymentDisputes(service);
  const pdfResponse = (result) =>
    new Response(result.bytes, {
      headers: {
        'content-type': 'application/pdf',
        'content-disposition': 'attachment; filename="' + result.file.filename + '"',
        'cache-control': 'no-store',
        'x-robots-tag': 'noindex, nofollow',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "sandbox; default-src 'none'",
      },
    });
  const context = async (store, origin) => {
    const payment = paymentAdapters[store.id],
      carrier = shippingAdapters[store.id];
    let verification;
    try {
      verification = payment?.verifyAccount ? await payment.verifyAccount() : null;
    } catch {
      verification = { ready: false, verified: false };
    }
    const paymentConnected = Boolean(
      payment &&
      payment.environment === environment &&
      payment.accountRef === store.paymentAccountRef &&
      (verification
        ? verification.ready === true
        : typeof payment.isReady !== 'function' || (await payment.isReady()) === true),
    );
    const shippingConnected = Boolean(
      carrier &&
      carrier.environment === environment &&
      carrier.accountRef === store.shippingAccountRef &&
      carrier.supportsBooking === true,
    );
    let documentReady = false;
    try {
      documentReady = Boolean(loadDocumentFont && documentPolicy(store, environment));
    } catch {
      /* Invalid private legal/tax policy must never publish an offer. */
    }
    const productionReady =
      environment === 'production' &&
      store.testOnly !== true &&
      store.productionAdmission?.approved === true &&
      documentReady &&
      store.operationalAdmission?.approved === true &&
      paymentConnected &&
      shippingConnected &&
      Boolean(privateStorage) &&
      Boolean(publicAbuseGuard);
    const eligibleCountries = productionReady
      ? store.markets
          .filter(
            (m) =>
              m.checkoutEnabled !== false &&
              m.delivery.some(
                (d) =>
                  d.enabled !== false &&
                  (d.pricing !== 'carrier' ||
                    shippingReadAdapters[store.id]?.accountRef === store.shippingAccountRef),
              ),
          )
          .map((m) => m.country)
      : [];
    const usesOtherMarketCheckout =
      origin !== store.paymentRecovery?.origin &&
      store.markets.some(
        (market) => market.checkout && new URL(market.checkout.successUrl).origin === origin,
      );
    return {
      schemaVersion: 1,
      storeId: store.id,
      environment,
      testOnly: store.testOnly === true,
      legalName: store.legalSnapshot.name,
      paymentConnected,
      paymentProvider: paymentConnected
        ? payment?.fixture === true
          ? 'fixture'
          : payment?.provider || null
        : null,
      paymentEnvironment:
        paymentConnected && payment?.provider === 'stripe' && verification?.verified === true
          ? environment === 'sandbox'
            ? 'test'
            : 'live'
          : null,
      paymentAccountVerified: paymentConnected && verification?.verified === true,
      embeddedCheckoutConfigured:
        paymentConnected &&
        typeof payment?.embeddedCheckoutConfigured === 'function' &&
        payment.embeddedCheckoutConfigured() === true,
      shippingConnected,
      documentReady,
      shippingQuotesConnected: Boolean(shippingReadAdapters[store.id]),
      productionReady,
      publishOffers: productionReady && eligibleCountries.length > 0,
      eligibleCountries,
      canCreateTestOrder: environment === 'sandbox' && store.testOnly === true,
      ...((await reviews.settings(store.id, environment)).enabled
        ? { reviewRequests: { consentVersion: 'review-request-v1' } }
        : {}),
      ...(store.paymentRecovery?.enabled === true && !usesOtherMarketCheckout
        ? {
            paymentRecovery: {
              noticeVersion: store.paymentRecovery.noticeVersion,
              reminderAfterHours: store.paymentRecovery.reminderAfterHours,
              reservationHours: store.paymentRecovery.reservationHours,
            },
          }
        : {}),
      fixtureCheckout:
        environment === 'sandbox' && store.testOnly === true && payment?.fixture === true,
    };
  };
  return async (request) => {
    try {
      const url = new URL(request.url);
      const store = await service.resolveHost(url.host, environment);
      if (request.method !== 'GET' && url.pathname !== '/api/stripe/webhook') {
        const origin = request.headers.get('origin');
        requireValue(!origin || origin === url.origin, 'origin_forbidden', 403);
      }
      const path = url.pathname;
      if (
        (request.method === 'POST' &&
          [
            '/api/quote',
            '/api/discount-preview',
            '/api/delivery-quotes',
            '/api/orders',
            '/api/payment-recovery',
          ].includes(path)) ||
        (request.method === 'POST' && path.startsWith('/api/reviews/'))
      ) {
        requireValue(
          environment !== 'production' || publicAbuseGuard,
          'public_guard_not_configured',
          503,
        );
        if (publicAbuseGuard)
          await publicAbuseGuard(
            request,
            store,
            {
              '/api/quote': 'quote',
              '/api/discount-preview': 'quote',
              '/api/delivery-quotes': 'delivery',
              '/api/orders': 'order',
              '/api/payment-recovery': 'order',
            }[path] || 'review',
          );
      }
      if (request.method === 'GET' && path === '/api/storefront-context')
        return json(await context(store, url.origin));
      const read = async ({ allowEmpty = false } = {}) => {
        try {
          const raw = await boundedBody(request);
          return allowEmpty && raw.trim() === '' ? {} : JSON.parse(raw);
        } catch (error) {
          if (error instanceof CommerceError) throw error;
          throw new CommerceError('invalid_json');
        }
      };
      const authorize = async (action) => {
        const principal = operatorAuthorize && (await operatorAuthorize(request, store, action));
        requireValue(
          principal &&
            identifier(principal.id) &&
            principal.storeId === store.id &&
            Array.isArray(principal.permissions) &&
            principal.permissions.includes(action),
          'operator_forbidden',
          403,
        );
        return principal;
      };
      if (path === '/api/reviews' && request.method === 'GET')
        return json(
          await reviews.list(store.id, environment, {
            sku: url.searchParams.get('sku') || undefined,
            page: url.searchParams.get('page'),
          }),
        );
      const reviewPhoto = path.match(/^\/api\/reviews\/photos\/([a-f0-9-]{36})$/);
      if (reviewPhoto && request.method === 'GET')
        return new Response(await reviews.photo(store.id, environment, reviewPhoto[1]), {
          headers: {
            'content-type': 'image/webp',
            'cache-control': 'private, no-store',
            'x-content-type-options': 'nosniff',
          },
        });
      if (path.startsWith('/api/reviews/') && request.method === 'POST') {
        if (path === '/api/reviews/photos') {
          const raw = JSON.parse(await boundedBody(request, 1450000));
          requireValue(
            typeof raw.bytes === 'string' && /^[a-zA-Z0-9+/]*={0,2}$/.test(raw.bytes),
            'invalid_review_photo',
          );
          const bytes = Uint8Array.from(atob(raw.bytes), (c) => c.charCodeAt(0));
          return json(await reviews.upload(store.id, environment, raw.token, bytes), 201);
        }
        const input = await read();
        if (path === '/api/reviews/request')
          return json(await reviews.requestLink(store.id, environment, input));
        if (path === '/api/reviews/access')
          return json(await reviews.access(store.id, environment, input.token));
        if (path === '/api/reviews/submit')
          return json(await reviews.submit(store.id, environment, input), 201);
        if (path === '/api/reviews/stop')
          return json(await reviews.stop(store.id, environment, input.token));
      }
      if (request.method === 'GET' && path === '/api/markets')
        return json(await operations.markets(store.id, environment));
      if (request.method === 'POST' && path === '/api/delivery-quotes')
        return json(
          await buyerDeliveryQuotes.create(
            store.id,
            environment,
            await read(),
            shippingReadAdapters[store.id],
          ),
        );
      if (path.startsWith('/api/operator/')) {
        const importPhoto = path.match(/^\/api\/operator\/reviews\/([a-f0-9-]{36})\/photos$/);
        if (importPhoto && request.method === 'POST') {
          const actor = await authorize('catalog'),
            raw = JSON.parse(await boundedBody(request, 1450000));
          requireValue(
            typeof raw.bytes === 'string' && /^[a-zA-Z0-9+/]*={0,2}$/.test(raw.bytes),
            'invalid_review_photo',
          );
          return json(
            await reviews.importPhoto(
              store.id,
              environment,
              importPhoto[1],
              Uint8Array.from(atob(raw.bytes), (c) => c.charCodeAt(0)),
              raw.sourceKey,
              actor.id,
            ),
            201,
          );
        }
        if (
          ['/api/operator/review-import/preview', '/api/operator/review-import/confirm'].includes(
            path,
          ) &&
          request.method === 'POST'
        ) {
          const actor = await authorize('catalog'),
            input = await read();
          return json(
            path.endsWith('/preview')
              ? await prepareReviewImport(service, store.id, environment, input)
              : await importReviews(service, store.id, environment, input, actor.id),
          );
        }
        if (path === '/api/operator/reviews' && request.method === 'GET') {
          await authorize('catalog');
          return json(
            await reviews.list(store.id, environment, {
              operator: true,
              page: url.searchParams.get('page'),
              deleted: url.searchParams.get('deleted') === '1',
            }),
          );
        }
        if (path === '/api/operator/review-settings') {
          const actor = await authorize('catalog');
          if (request.method === 'GET') return json(await reviews.settings(store.id, environment));
          if (request.method === 'POST')
            return json(await reviews.saveSettings(store.id, environment, await read(), actor.id));
        }
        const reviewAction = path.match(/^\/api\/operator\/reviews\/([a-f0-9-]{36})$/);
        if (reviewAction && request.method === 'POST') {
          const actor = await authorize('catalog');
          return json(
            await reviews.moderate(store.id, environment, reviewAction[1], await read(), actor.id),
          );
        }
        const privateReviewPhoto = path.match(/^\/api\/operator\/review-photos\/([a-f0-9-]{36})$/);
        if (privateReviewPhoto && request.method === 'POST') {
          const actor = await authorize('catalog');
          return json(
            await reviews.moderatePhoto(
              store.id,
              environment,
              privateReviewPhoto[1],
              await read(),
              actor.id,
            ),
          );
        }
        if (privateReviewPhoto && request.method === 'GET') {
          await authorize('catalog');
          return new Response(
            await reviews.photo(store.id, environment, privateReviewPhoto[1], true),
            {
              headers: {
                'content-type': 'image/webp',
                'cache-control': 'no-store',
                'x-content-type-options': 'nosniff',
              },
            },
          );
        }
        const handed = path.match(/^\/api\/operator\/orders\/([a-f0-9-]{36})\/handed-over$/);
        if (handed && request.method === 'POST') {
          const actor = await authorize('ship');
          return json(await reviews.markShipped(store.id, environment, handed[1], actor.id));
        }
        if (request.method === 'GET' && path === '/api/operator/discounts') {
          await authorize('catalog');
          return json(await new Discounts(service).list(store.id, environment));
        }
        if (request.method === 'GET' && path === '/api/operator/session') {
          const principal = await authorize('read');
          return json({
            authenticated: true,
            method: principal.authentication === 'access' ? 'access' : 'bearer',
            operatorId: principal.id,
            permissions: principal.permissions,
            expiresAt: principal.expiresAt ?? null,
          });
        }
        if (request.method === 'GET' && path === '/api/operator/shipping-capability') {
          const actor = await authorize('ship');
          const keys = ['country', 'delivery', 'service'];
          requireValue(
            [...url.searchParams.keys()].length === 3 &&
              keys.every((key) => url.searchParams.getAll(key).length === 1),
            'invalid_shipping_capability',
          );
          return json(
            await shipping.bookingCapability(
              store.id,
              environment,
              {
                country: url.searchParams.get('country'),
                deliveryId: url.searchParams.get('delivery'),
                serviceId: url.searchParams.get('service'),
              },
              shippingAdapters[store.id],
              actor.id,
            ),
          );
        }
        if (request.method === 'GET' && path === '/api/operator/shipping-locker-catalog') {
          const actor = await authorize('ship');
          requireValue(
            [...url.searchParams.keys()].length === 2 &&
              ['courier', 'q'].every((key) => url.searchParams.getAll(key).length === 1),
            'invalid_locker_search',
          );
          return json(
            await shipping.diagnosticLockers(
              store.id,
              environment,
              url.searchParams.get('courier'),
              url.searchParams.get('q'),
              shippingReadAdapters[store.id],
              actor.id,
            ),
          );
        }
        if (request.method === 'POST' && path === '/api/operator/logout') {
          requireValue(operatorSessions?.isConfigured(store), 'operator_forbidden', 403);
          return json(await operatorSessions.logout(request, store));
        }
        const financialOriginal = path.match(
          /^\/api\/operator\/financial-files\/([a-zA-Z0-9_-]+)$/,
        );
        if (financialOriginal && request.method === 'GET') {
          await authorize('finance');
          return json(await financeIO.original(store.id, environment, financialOriginal[1]));
        }
        const partnerCheckout = path.match(
          /^\/api\/operator\/orders\/([a-zA-Z0-9_-]+)\/wholesale-checkout$/,
        );
        if (partnerCheckout && request.method === 'POST') {
          const actor = await authorize('wholesale');
          requireValue(
            await service.one(
              'SELECT order_id FROM wholesale_orders WHERE store_id=? AND order_id=?',
              store.id,
              partnerCheckout[1],
            ),
            'wholesale_order_required',
            404,
          );
          if (environment === 'production')
            requireValue((await context(store)).productionReady, 'checkout_not_admitted', 503);
          const adapter = paymentAdapters[store.id];
          requireValue(
            adapter &&
              adapter.accountRef === store.paymentAccountRef &&
              adapter.environment === environment,
            'stripe_not_connected',
            503,
          );
          const session = await service.checkout(
            store.id,
            environment,
            partnerCheckout[1],
            adapter,
          );
          await service.db.batch(
            service.event(store.id, 'WholesaleCheckoutPrepared', partnerCheckout[1], {
              actorRef: actor.id,
            }),
          );
          return json(session);
        }
        const mailCommand = path.match(
          /^\/api\/operator\/notifications\/([a-zA-Z0-9_-]+)(?:\/(execute))?$/,
        );
        if (mailCommand && request.method === 'GET') {
          await authorize('read');
          return json(await notifications.preview(store.id, environment, mailCommand[1]));
        }
        if (mailCommand?.[2] === 'execute' && request.method === 'POST') {
          const actor = await authorize('operate');
          return json(await notifications.execute(store.id, environment, mailCommand[1], actor.id));
        }
        const receiveReturn = path.match(
          /^\/api\/operator\/orders\/([a-zA-Z0-9_-]+)\/return-receipts$/,
        );
        const unshipped = path.match(
          /^\/api\/operator\/orders\/([a-zA-Z0-9_-]+)\/cancel-unshipped$/,
        );
        if (unshipped && request.method === 'POST') {
          const actor = await authorize('stock');
          return json(
            await returns.cancelUnshipped(
              store.id,
              environment,
              unshipped[1],
              await read(),
              actor.id,
            ),
          );
        }
        if (receiveReturn && request.method === 'POST') {
          const actor = await authorize('stock');
          return json(
            await returns.receive(store.id, environment, receiveReturn[1], await read(), actor.id),
          );
        }
        const draftPath = path.match(/^\/api\/operator\/catalog-drafts\/([a-zA-Z0-9_-]+)$/);
        if (draftPath && request.method === 'GET') {
          await authorize('catalog');
          return json(await catalogOperations.draft(store.id, environment, draftPath[1]));
        }
        if (path === '/api/operator/catalog-drafts' && request.method === 'POST') {
          const actor = await authorize('catalog');
          return json(
            await catalogOperations.saveDraft(store.id, environment, await read(), actor.id),
          );
        }
        if (path === '/api/operator/catalog-media' && request.method === 'POST') {
          const actor = await authorize('catalog');
          requireValue(
            request.headers.get('content-type') === 'image/webp',
            'invalid_catalog_image',
          );
          return json(
            await catalogMedia.put(
              store.id,
              environment,
              await limitedBytes(request.body),
              actor.id,
            ),
          );
        }
        const thumbnailUpload = path.match(
          /^\/api\/operator\/catalog-media\/(img_[a-f0-9]{64})\/thumbnail$/,
        );
        if (thumbnailUpload && request.method === 'POST') {
          const actor = await authorize('catalog');
          requireValue(
            request.headers.get('content-type') === 'image/webp',
            'invalid_catalog_thumbnail',
          );
          return json(
            await catalogMedia.putThumbnail(
              store.id,
              environment,
              thumbnailUpload[1],
              await limitedBytes(request.body, 128 * 1024),
              actor.id,
            ),
          );
        }
        const privateImage = path.match(/^\/api\/operator\/catalog-media\/([a-zA-Z0-9_-]+)$/);
        if (privateImage && request.method === 'GET') {
          await authorize('catalog');
          return new Response(
            await catalogMedia.get(store.id, environment, privateImage[1], false),
            {
              headers: {
                'content-type': 'image/webp',
                'cache-control': 'no-store',
                'x-content-type-options': 'nosniff',
                'x-robots-tag': 'noindex',
              },
            },
          );
        }
        const reads = {
          '/api/operator/finished-stock': () => finishedStock.list(store.id, environment),
          '/api/operator/components': () => backoffice.inventory(store.id, environment),
          '/api/operator/financials': () => backoffice.financials(store.id, environment),
          '/api/operator/wholesale': () => wholesale.overview(store.id, environment),
          '/api/operator/automation': () => jobs.overview(store.id, environment),
          '/api/operator/catalog': () => catalogOperations.list(store.id, environment),
          '/api/operator/disputes': () => disputes.list(store.id, environment),
        };
        if (request.method === 'GET' && reads[path]) {
          await authorize('read');
          return json(await reads[path]());
        }
        const writes = {
          '/api/operator/finished-lots': [
            'stock',
            (input, actor) => finishedStock.receive(store.id, environment, input, actor),
          ],
          '/api/operator/finished-controls': [
            'stock',
            (input, actor) => finishedStock.control(store.id, environment, input, actor),
          ],
          '/api/operator/shipping-origins': [
            'ship',
            (input, actor) => shipping.origin(store.id, environment, input, actor),
          ],
          '/api/operator/shipping-lockers': [
            'ship',
            (input, actor) =>
              shipping.lockers(store.id, environment, input, shippingReadAdapters[store.id], actor),
          ],
          '/api/operator/lot-controls': [
            'stock',
            (input, actor) => backoffice.controlLot(store.id, environment, input, actor),
          ],
          '/api/operator/wholesale-approvals': [
            'wholesale',
            (input, actor) => wholesale.approval(store.id, environment, input, actor),
          ],
          '/api/operator/components': [
            'stock',
            (input, actor) => backoffice.component(store.id, environment, input, actor),
          ],
          '/api/operator/lots': [
            'stock',
            (input, actor) => backoffice.receive(store.id, environment, input, actor),
          ],
          '/api/operator/recipes': [
            'stock',
            (input, actor) => backoffice.recipe(store.id, environment, input, actor),
          ],
          '/api/operator/assemblies': [
            'stock',
            (input, actor) => backoffice.assemble(store.id, environment, input, actor),
          ],
          '/api/operator/financial-imports': [
            'finance',
            (input, actor) => backoffice.importSources(store.id, environment, input, actor),
          ],
          '/api/operator/financial-csv': [
            'finance',
            (input, actor) => financeIO.import(store.id, environment, input, actor),
          ],
          '/api/operator/financial-stripe': [
            'finance',
            (input, actor) =>
              financeIO.importStripe(
                store.id,
                environment,
                input,
                paymentAdapters[store.id],
                actor,
              ),
          ],
          '/api/operator/discounts': [
            'catalog',
            (input, actor) => new Discounts(service).save(store.id, environment, input, actor),
          ],
          '/api/operator/catalog-revisions': [
            'catalog',
            (input, actor) => catalogOperations.revise(store.id, environment, input, actor),
          ],
          '/api/operator/reconciliations': [
            'finance',
            (input, actor) => backoffice.reconcile(store.id, environment, input, actor),
          ],
          '/api/operator/wholesale-price-lists': [
            'wholesale',
            (input, actor) => wholesale.priceList(store.id, environment, input, actor),
          ],
          '/api/operator/wholesale-partners': [
            'wholesale',
            (input, actor) => wholesale.partner(store.id, environment, input, actor),
          ],
          '/api/operator/wholesale-quotes': [
            'wholesale',
            (input, actor) => wholesale.quote(store.id, environment, input, actor),
          ],
          '/api/operator/wholesale-reorders': [
            'wholesale',
            (input, actor) => wholesale.reorder(store.id, environment, input, actor),
          ],
        };
        if (request.method === 'POST' && writes[path]) {
          const [grant, run] = writes[path],
            principal = await authorize(grant);
          return json(await run(await read(), principal.id));
        }
        if (request.method === 'POST' && path === '/api/operator/automation/run') {
          await authorize('operate');
          return json(await jobs.scheduled(store.id, environment));
        }
        const financialExport = path.match(
          /^\/api\/operator\/financial-exports\/(financials|documents|journals)$/,
        );
        if (financialExport && request.method === 'GET') {
          await authorize('finance');
          const result = await financeIO.export(
            store.id,
            environment,
            financialExport[1],
            url.searchParams.has('from') || url.searchParams.has('to')
              ? {
                  from: url.searchParams.has('from')
                    ? Number(url.searchParams.get('from'))
                    : undefined,
                  to: url.searchParams.has('to') ? Number(url.searchParams.get('to')) : undefined,
                }
              : {},
          );
          return new Response(result.text, {
            headers: {
              'content-type': 'text/csv; charset=utf-8',
              'content-disposition': 'attachment; filename="' + result.filename + '"',
              'cache-control': 'no-store',
              'x-robots-tag': 'noindex, nofollow',
              'x-content-type-options': 'nosniff',
            },
          });
        }
        const retryJob = path.match(/^\/api\/operator\/automation\/([a-zA-Z0-9_-]+)\/retry$/);
        if (request.method === 'POST' && retryJob) {
          const actor = await authorize('operate');
          await jobs.retry(store.id, environment, retryJob[1], actor.id);
          return json({ queued: true });
        }
        const wholesaleAccept = path.match(
          /^\/api\/operator\/wholesale-quotes\/([a-zA-Z0-9_-]+)\/accept$/,
        );
        if (request.method === 'POST' && wholesaleAccept) {
          const principal = await authorize('wholesale');
          return json(
            await wholesale.accept(store.id, environment, wholesaleAccept[1], principal.id),
          );
        }
        if (request.method === 'GET' && path === '/api/operator/overview') {
          const principal = await authorize('read');
          return json({
            ...(await operations.overview(store.id, environment)),
            permissions: principal.permissions || [],
            integrations: {
              payments: Boolean(paymentAdapters[store.id]),
              refunds: Boolean(paymentAdapters[store.id]?.createRefund),
              shipping: shippingAdapters[store.id]?.supportsIdempotentCreate === true,
              shippingQuotes: Boolean(shippingReadAdapters[store.id]?.quote),
              shippingBooking: shippingAdapters[store.id]?.supportsBooking === true,
            },
          });
        }
        if (request.method === 'GET' && path === '/api/operator/orders') {
          await authorize('read');
          return json(
            await operations.ordersPage(store.id, environment, {
              ...(url.searchParams.has('before')
                ? { before: Number(url.searchParams.get('before')) }
                : {}),
              ...(url.searchParams.has('beforeId')
                ? { beforeId: url.searchParams.get('beforeId') }
                : {}),
            }),
          );
        }
        if (request.method === 'POST' && path === '/api/operator/stock-adjustments') {
          const principal = await authorize('stock');
          return json(
            await operations.adjustStock(store.id, environment, await read(), principal.id),
          );
        }
        const detail = path.match(/^\/api\/operator\/orders\/([a-zA-Z0-9_-]+)(?:\/(documents))?$/);
        if (detail && request.method === 'GET') {
          await authorize('read');
          const order = await service.getOrder(store.id, environment, detail[1]);
          return json({
            order,
            stockQuality: await finishedStock.order(store.id, environment, order.id),
            files: await files.list(store.id, environment, order.id),
            shippingPreparation:
              (environment === 'sandbox' && store.testOnly === true) ||
              store.operationalAdmission?.approved === true
                ? await shipping.detail(store.id, environment, order.id)
                : undefined,
            refundCommands: await refunds.list(store.id, environment, order.id),
            returnReceipts: await returns.list(store.id, environment, order.id),
            disputes: await disputes.list(store.id, environment, order.id),
            shipmentCommands: await shipmentCommands.list(store.id, environment, order.id),
            tracking: (
              await service.rows(
                "SELECT o.payload_json FROM shipment_observations o JOIN shipment_commands c ON c.store_id=o.store_id AND c.id=o.command_id WHERE c.store_id=? AND c.order_id=? AND o.kind='tracking' ORDER BY o.received_at,o.id LIMIT 100",
                store.id,
                order.id,
              )
            ).map((r) => JSON.parse(r.payload_json)),
            documents: await operations.listDocuments(store.id, environment, order.id),
            refunds: await service.rows(
              'SELECT * FROM refunds WHERE store_id=? AND order_id=?',
              store.id,
              order.id,
            ),
            shipment: await service.one(
              'SELECT * FROM shipments WHERE store_id=? AND order_id=?',
              store.id,
              order.id,
            ),
          });
        }
        if (detail?.[2] === 'documents' && request.method === 'POST') {
          const principal = await authorize('document');
          return json(
            await operations.issueDocument(
              store.id,
              environment,
              detail[1],
              await read(),
              principal.id,
            ),
          );
        }
        const document = path.match(/^\/api\/operator\/documents\/([a-zA-Z0-9_-]+)(?:\/(pdf))?$/);
        const file = path.match(/^\/api\/operator\/files\/([a-zA-Z0-9_-]+)$/);
        if (file && request.method === 'GET') {
          await authorize('read');
          const result = await files.get(store.id, environment, file[1]);
          return new Response(result.bytes, {
            headers: {
              'content-type': 'application/pdf',
              'content-disposition': 'attachment; filename="' + result.file.filename + '"',
              'cache-control': 'no-store',
              'x-robots-tag': 'noindex, nofollow',
              'x-content-type-options': 'nosniff',
              'content-security-policy': "sandbox; default-src 'none'",
            },
          });
        }
        const upload = path.match(
          /^\/api\/operator\/orders\/([a-zA-Z0-9_-]+)\/files\/([a-zA-Z0-9_-]+)$/,
        );
        if (upload && request.method === 'POST') {
          const actor = await authorize('document');
          requireValue(
            request.headers.get('content-type') === 'application/pdf',
            'invalid_private_file',
          );
          return json(
            await files.put(
              store.id,
              environment,
              upload[1],
              {
                id: upload[2],
                bytes: await limitedBytes(request.body),
                filename: request.headers.get('x-file-name') || 'attachment.pdf',
              },
              actor.id,
            ),
          );
        }
        if (document && request.method === 'GET') {
          const actor = await authorize('read');
          const record = await operations.getDocument(store.id, environment, document[1]);
          if (document[2]) {
            const file = await documentFiles.ensure(store.id, environment, record, actor.id);
            return pdfResponse(await files.get(store.id, environment, file.id));
          }
          return json(record);
        }
        const prepareRefund = path.match(
          /^\/api\/operator\/orders\/([a-zA-Z0-9_-]+)\/refund-commands$/,
        );
        const prepareShipment = path.match(
          /^\/api\/operator\/orders\/([a-zA-Z0-9_-]+)\/shipment-commands$/,
        );
        if (prepareShipment && request.method === 'POST') {
          const actor = await authorize('ship');
          return json(
            await shipmentCommands.prepare(
              store.id,
              environment,
              prepareShipment[1],
              await read(),
              actor.id,
            ),
          );
        }
        const shipmentAction = path.match(
          /^\/api\/operator\/shipment-commands\/([a-zA-Z0-9_-]+)\/(execute|reconcile|refresh|cancel)$/,
        );
        if (shipmentAction && request.method === 'POST') {
          const actor = await authorize('ship'),
            id = shipmentAction[1],
            adapter = shippingAdapters[store.id];
          if (shipmentAction[2] === 'execute')
            return json(
              await shipmentCommands.execute(store.id, environment, id, adapter, actor.id),
            );
          if (shipmentAction[2] === 'reconcile')
            return json(
              await shipmentCommands.reconcile(
                store.id,
                environment,
                id,
                await read(),
                adapter,
                actor.id,
              ),
            );
          if (shipmentAction[2] === 'refresh')
            return json(
              await shipmentCommands.refresh(store.id, environment, id, adapter, actor.id),
            );
          return json(await shipmentCommands.cancel(store.id, environment, id, actor.id));
        }
        const prepareShipping = path.match(
          /^\/api\/operator\/orders\/([a-zA-Z0-9_-]+)\/shipping-plans$/,
        );
        if (prepareShipping && request.method === 'POST') {
          const principal = await authorize('ship');
          return json(
            await shipping.prepare(
              store.id,
              environment,
              prepareShipping[1],
              await read(),
              principal.id,
            ),
          );
        }
        const quoteShipping = path.match(
          /^\/api\/operator\/shipping-plans\/([a-zA-Z0-9_-]+)\/quotes$/,
        );
        if (quoteShipping && request.method === 'POST') {
          const principal = await authorize('ship');
          return json(
            await shipping.quote(
              store.id,
              environment,
              quoteShipping[1],
              await read(),
              shippingReadAdapters[store.id],
              principal.id,
            ),
          );
        }
        if (prepareRefund && request.method === 'POST') {
          const principal = await authorize('refund');
          return json(
            await refunds.prepare(
              store.id,
              environment,
              prepareRefund[1],
              await read(),
              principal.id,
            ),
          );
        }
        const executeRefund = path.match(
          /^\/api\/operator\/refund-commands\/([a-zA-Z0-9_-]+)\/execute$/,
        );
        if (executeRefund && request.method === 'POST') {
          const principal = await authorize('refund');
          return json(
            await refunds.execute(
              store.id,
              environment,
              executeRefund[1],
              paymentAdapters[store.id],
              principal.id,
            ),
          );
        }
        const cancelRefund = path.match(
          /^\/api\/operator\/refund-commands\/([a-zA-Z0-9_-]+)\/cancel$/,
        );
        if (cancelRefund && request.method === 'POST') {
          const principal = await authorize('refund');
          return json(await refunds.cancel(store.id, environment, cancelRefund[1], principal.id));
        }
      }
      const publicImage = path.match(/^\/api\/catalog-media\/([a-zA-Z0-9_-]+)$/);
      if (publicImage && request.method === 'GET') {
        const size = url.searchParams.get('size');
        requireValue(size === null || size === '192', 'invalid_catalog_thumbnail');
        return new Response(
          await catalogMedia.get(store.id, environment, publicImage[1], true, {
            thumbnail: size === '192',
          }),
          {
            headers: {
              'content-type': 'image/webp',
              'cache-control': 'public, max-age=300',
              'x-content-type-options': 'nosniff',
            },
          },
        );
      }
      if (request.method === 'GET' && path === '/api/catalog')
        return json(await service.catalog(store.id, environment));
      if (request.method === 'POST' && path === '/api/quote')
        return json(await service.quote(store.id, environment, await read()));
      if (request.method === 'POST' && path === '/api/discount-preview')
        return json(await new Discounts(service).preview(store.id, environment, await read()));
      if (request.method === 'POST' && path === '/api/payment-recovery') {
        const input = await read();
        requireValue(
          input && Object.keys(input).length === 1 && typeof input.token === 'string',
          'invalid_payment_recovery',
        );
        return json(await recovery.resolve(store.id, environment, input.token));
      }
      if (request.method === 'POST' && path === '/api/orders') {
        if (environment === 'production')
          requireValue((await context(store)).productionReady, 'checkout_not_admitted', 503);
        const token = request.headers.get('order-access-token');
        requireValue(
          typeof token === 'string' && /^[a-zA-Z0-9_-]{32,128}$/.test(token),
          'invalid_order_token',
        );
        const result = await service.createOrder(
          store.id,
          environment,
          await read(),
          request.headers.get('idempotency-key'),
          token,
        );
        return json(result, result.replayed ? 200 : 201);
      }
      if (request.method === 'POST' && path === '/api/stripe/webhook') {
        const adapter = paymentAdapters[store.id];
        requireValue(adapter, 'stripe_not_connected', 503);
        const event = await adapter.verifyEvent(
          await boundedBody(request),
          request.headers.get('stripe-signature'),
          {
            checkoutInScope: async (session) => {
              if (session.metadata?.store_id === store.id) return true;
              const reference = (value) =>
                typeof value === 'string' && value.length <= 200 ? value : null;
              const own = await service.one(
                'SELECT o.id FROM orders o JOIN stores s ON s.id=o.store_id WHERE o.store_id=? AND s.environment=? AND (o.checkout_id=? OR o.id=? OR o.id=? OR o.payment_id=?) LIMIT 1',
                store.id,
                environment,
                reference(session.id),
                reference(session.metadata?.order_id),
                reference(session.client_reference_id),
                reference(session.payment_intent),
              );
              // A known own session with removed/conflicting metadata must not be hidden.
              requireValue(!own, 'stripe_store_mismatch', 403);
              if (session.metadata?.store_id !== undefined) {
                requireValue(identifier(session.metadata.store_id), 'stripe_metadata_invalid');
                return false;
              }
              // Unscoped sessions carrying our core markers are ambiguous, not foreign.
              requireValue(
                session.metadata?.environment === undefined &&
                  session.metadata?.order_id === undefined,
                'stripe_metadata_invalid',
              );
              return false;
            },
          },
        );
        if (event) {
          if (event.kind === 'dispute') {
            await disputes.accept(store.id, environment, event);
          } else if (event.kind === 'refund') {
            await operations.acceptRefundEvent(store.id, environment, event);
            await refunds.observe(store.id, environment, event);
          } else {
            requireValue(event.storeId === store.id, 'stripe_store_mismatch', 403);
            await service.acceptPayment(store.id, environment, event);
            await operations.applyPendingRefunds(store.id, environment);
          }
        }
        return json({ received: true });
      }
      const buyerPdf = path.match(/^\/api\/orders\/([a-zA-Z0-9_-]+)\/documents\/([a-zA-Z0-9_-]+)$/);
      if (buyerPdf && request.method === 'GET') {
        const token = request.headers.get('authorization')?.replace(/^Bearer /, '');
        const order = await service.authorizeOrder(store.id, environment, buyerPdf[1], token);
        const record = await operations.getDocument(store.id, environment, buyerPdf[2]);
        requireValue(
          record.order_id === order.id && ['sale', 'credit'].includes(record.kind),
          'document_not_found',
          404,
        );
        const file = await documentFiles.ensure(
          store.id,
          environment,
          record,
          'buyer_document_export',
        );
        return pdfResponse(await files.get(store.id, environment, file.id));
      }
      const match = path.match(
        /^\/api\/orders\/([a-zA-Z0-9_-]+)(?:\/(checkout|withdrawal|receipt|analytics))?$/,
      );
      if (match) {
        const token = request.headers.get('authorization')?.replace(/^Bearer /, '');
        const recovering = token?.startsWith('r1_') === true;
        if (recovering)
          requireValue(
            (request.method === 'GET' && [undefined, 'receipt'].includes(match[2])) ||
              (request.method === 'POST' && match[2] === 'checkout'),
            'payment_recovery_forbidden',
            403,
          );
        const order = recovering
          ? await recovery.authorize(store.id, environment, token, match[1])
          : await service.authorizeOrder(store.id, environment, match[1], token);
        if (request.method === 'POST' && match[2] === 'analytics')
          return json(await analytics.capture(store.id, environment, order, await read()));
        if (request.method === 'GET' && !match[2]) return json(order);
        if (request.method === 'GET' && match[2] === 'receipt') {
          const shipment = await service.one(
            "SELECT state,tracking FROM shipments WHERE store_id=? AND order_id=? AND (first_attempt_at IS NOT NULL OR state='registered')",
            store.id,
            order.id,
          );
          const documents = await operations.listDocuments(store.id, environment, order.id);
          return json({
            orderId: order.id,
            paymentState: order.payment_state,
            fulfillmentState: order.fulfillment_state,
            fulfillmentBlocked:
              !shipment &&
              ['pending', 'ready', 'stock_exception'].includes(order.fulfillment_state) &&
              (order.fulfillment_state === 'stock_exception' ||
                (await finishedStock.order(store.id, environment, order.id)).blocked),
            shipment: shipment || null,
            tracking: (
              await service.rows(
                "SELECT o.payload_json FROM shipment_observations o JOIN shipment_commands c ON c.store_id=o.store_id AND c.id=o.command_id WHERE c.store_id=? AND c.order_id=? AND o.kind='tracking' ORDER BY o.received_at,o.id LIMIT 100",
                store.id,
                order.id,
              )
            ).map((r) => JSON.parse(r.payload_json)),
            documents: documents.map((d) => ({
              id: d.id,
              kind: d.kind,
              number: d.series + '-' + d.year + '-' + d.number,
              testOnly: d.payload.internalTestDocument === true,
            })),
            withdrawalRequested: Boolean(
              await service.one(
                'SELECT order_id FROM withdrawals WHERE store_id=? AND order_id=?',
                store.id,
                order.id,
              ),
            ),
          });
        }
        if (request.method === 'POST' && match[2] === 'checkout') {
          if (recovering)
            requireValue(
              (await recovery.resolve(store.id, environment, token)).state === 'open',
              'checkout_unavailable',
              409,
            );
          if (environment === 'production')
            requireValue((await context(store)).productionReady, 'checkout_not_admitted', 503);
          requireValue(paymentAdapters[store.id], 'stripe_not_connected', 503);
          const input = await read({ allowEmpty: true });
          requireValue(
            input &&
              typeof input === 'object' &&
              !Array.isArray(input) &&
              Object.keys(input).every((k) => k === 'uiMode'),
            'invalid_checkout_options',
          );
          const uiMode = input.uiMode === undefined ? 'hosted' : input.uiMode;
          requireValue(['hosted', 'embedded'].includes(uiMode), 'checkout_mode_invalid');
          return json(
            await service.checkout(store.id, environment, order.id, paymentAdapters[store.id], {
              uiMode,
            }),
          );
        }
        if (request.method === 'POST' && match[2] === 'withdrawal')
          return json(await service.requestWithdrawal(store.id, environment, order.id), 202);
      }
      const admin = path.match(/^\/api\/operator\/orders\/([a-zA-Z0-9_-]+)\/(pack|ship)$/);
      if (request.method === 'POST' && admin) {
        const actor = await authorize(admin[2]);
        if (admin[2] === 'pack')
          return json(await service.markPacked(store.id, environment, admin[1], actor.id));
        requireValue(shippingAdapters[store.id], 'shipping_not_connected', 503);
        requireValue(
          shippingAdapters[store.id].supportsIdempotentCreate === true &&
            typeof shippingAdapters[store.id].create === 'function',
          'legacy_shipping_not_supported',
          503,
        );
        return json(
          await service.registerShipment(
            store.id,
            environment,
            admin[1],
            shippingAdapters[store.id],
          ),
        );
      }
      return json({ error: 'route_not_found' }, 404);
    } catch (error) {
      if (error instanceof CommerceError) return json({ error: error.code }, error.status);
      const guarded = [
        'stock_quality_hold',
        'stock_policy_immutable',
        'stock_tracking_transition_requires_empty',
      ];
      const code = guarded.find((code) => String(error.message).includes(code));
      if (code) return json({ error: code }, 409);
      // Do not expose provider errors, SQL, webhook secrets or customer data.
      return json({ error: 'operation_failed' }, 500);
    }
  };
}
