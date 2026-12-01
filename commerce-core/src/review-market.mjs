import { requireValue } from './validation.mjs';

// The caller has already resolved this URL to exactly one registered store.
// Market form URLs are validated shop configuration; the client supplies neither.
export async function reviewMarketScope(service, store, origin, relayCountry) {
  const dedicated = store.markets.filter((market) => market.reviewFormUrl);
  if (!dedicated.length) {
    requireValue(!relayCountry, 'route_not_found', 404);
    return null;
  }

  const settings = await service.one(
    'SELECT origin FROM review_settings WHERE store_id=?',
    store.id,
  );
  const primary = settings?.origin;
  const regional = dedicated.filter((market) => new URL(market.reviewFormUrl).origin === origin);
  if (regional.length) {
    requireValue(
      regional.length === 1 &&
        origin !== primary &&
        (!relayCountry || regional[0].country === relayCountry),
      'route_not_found',
      404,
    );
    return { countries: [regional[0].country], primary: false };
  }

  requireValue(!relayCountry && primary === origin, 'route_not_found', 404);
  return {
    countries: store.markets
      .filter((market) => !market.reviewFormUrl && market.checkoutEnabled !== false)
      .map((market) => market.country),
    primary: true,
  };
}

export function reviewOrderInScope(snapshot, scope) {
  if (!scope) return true;
  if (snapshot.country != null) return scope.countries.includes(snapshot.country);
  // Before the country was included in some primary-form snapshots, a verified
  // shipping destination was stored on the order. The merchant and currency cannot substitute for it.
  const destination = [
    snapshot.customer?.address?.country,
    snapshot.customer?.locker?.country,
  ].filter((country) => country != null);
  return (
    scope.primary &&
    destination.length > 0 &&
    scope.countries.includes(destination[0]) &&
    destination.every((country) => country === destination[0])
  );
}
