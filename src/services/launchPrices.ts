/**
 * Restoring regular prices when a launch ends.
 *
 * A launch price that has to be switched back by hand gets forgotten, and
 * a shop still advertising "Launch price ends Dec 25" in January reads as
 * careless. Each product on a launch records what its price goes back to
 * and when; this sweep restores it and strips the launch lines from the
 * description, so nothing is left claiming an offer that has ended.
 *
 * Runs at boot and hourly after that, so a restart mid-launch catches up
 * immediately rather than waiting for the next tick.
 */
import type { Api } from 'grammy';
import { logger } from '../logger.js';
import { getProduct, updateProduct } from '../db/queries.js';
import { listLaunchPromos, setLaunchPromo } from './settings.js';
import * as adminLog from './adminLog.js';

const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
let timer: ReturnType<typeof setInterval> | null = null;

/** Remove the struck-through price and the "ends" line from a description. */
export function stripLaunchLines(description: string | null): string {
  if (!description) return '';
  return description
    .split('\n')
    .filter((line) => !/^~~Regular price/i.test(line.trim()) && !/^⏳\s*Launch price ends/i.test(line.trim()))
    .join('\n')
    .replace(/^\n+/, '');
}

export async function applyExpiredLaunchPrices(api: Api | null): Promise<number> {
  const now = Date.now();
  let restored = 0;
  for (const { productId, promo } of listLaunchPromos()) {
    if (Date.parse(promo.ends_at) > now) continue;
    const product = await getProduct(productId).catch(() => null);
    if (!product) {
      // The product is gone; drop the record so this is not retried hourly.
      await setLaunchPromo(productId, null).catch(() => {});
      continue;
    }
    try {
      await updateProduct(productId, {
        price: promo.regular_price,
        description: stripLaunchLines(product.description),
      });
      await setLaunchPromo(productId, null);
      restored += 1;
      logger.info(
        { productId, from: product.price, to: promo.regular_price },
        'launch price ended - regular price restored',
      );
      if (api) {
        await adminLog
          .logBalanceChange(api, {
            user: { telegram_id: 0, username: null, first_name: 'system' },
            delta: 0,
            balanceAfter: 0,
            by: 'order' as const,
            reason:
              `LAUNCH ENDED - ${product.name}: $${product.price} -> $${promo.regular_price}. ` +
              'The launch lines were removed from its description.',
          })
          .catch((err) => logger.warn({ err, productId }, 'launch-end admin log failed'));
      }
    } catch (err) {
      // Left in place so the next sweep tries again rather than silently
      // leaving the product on its launch price for good.
      logger.error({ err, productId }, 'restoring regular price failed');
    }
  }
  return restored;
}

export function startLaunchPriceSweep(api: Api): void {
  if (timer) return;
  void applyExpiredLaunchPrices(api).catch((err) =>
    logger.warn({ err }, 'initial launch-price sweep failed'),
  );
  timer = setInterval(() => {
    void applyExpiredLaunchPrices(api).catch((err) =>
      logger.warn({ err }, 'launch-price sweep failed'),
    );
  }, SWEEP_INTERVAL_MS);
  logger.info({ everyMs: SWEEP_INTERVAL_MS }, 'launch-price sweep started');
}
