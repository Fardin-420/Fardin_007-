/**
 * Telling buyers a sold-out product is back.
 *
 * A buyer who reaches an empty product page is the most motivated buyer
 * the shop has, and without this they simply leave. They can subscribe
 * from the product page; the moment stock arrives, every watcher gets one
 * message with a button straight back to the product.
 *
 * The list is cleared as it is notified, so a restock is announced once
 * and a buyer who wants telling again subscribes again.
 */
import type { Api } from 'grammy';
import { InlineKeyboard } from 'grammy';
import { logger } from '../logger.js';
import { getProduct } from '../db/queries.js';
import { clearRestockWatchers, getRestockWatchers } from './settings.js';

export async function notifyRestock(api: Api, productId: number): Promise<number> {
  const watchers = getRestockWatchers(productId);
  if (watchers.length === 0) return 0;
  const product = await getProduct(productId);
  if (!product) return 0;
  const inStock = product.unlimited_stock || product.stock > 0;
  if (!inStock) return 0;

  // Cleared first: a crash midway through should not spam the whole list
  // again on the next restock.
  await clearRestockWatchers(productId);

  const kb = new InlineKeyboard().text('🛒 Buy now', `prod:${productId}`);
  let sent = 0;
  for (const telegramId of watchers) {
    try {
      await api.sendMessage(
        telegramId,
        `🔔 <b>Back in stock</b>\n\n${product.emoji ?? ''} <b>${product.name}</b> is available again.`,
        { parse_mode: 'HTML', reply_markup: kb },
      );
      sent += 1;
    } catch (err) {
      // A buyer who blocked the bot or deleted the chat is skipped; the
      // rest of the list must still be told.
      logger.debug({ err, telegramId, productId }, 'restock notice not delivered');
    }
    // Telegram throttles bulk sends; a small gap keeps the run under it.
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  logger.info({ productId, watchers: watchers.length, sent }, 'restock notices sent');
  return sent;
}
