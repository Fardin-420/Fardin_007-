/**
 * Runtime settings cache. The bot reads admin-editable values
 * (texts, colors, emojis) from this in-memory cache. Reload after
 * changes by calling `refreshSettings()`.
 */
import { deleteSetting, getAllSettings, setSetting } from '../db/queries.js';
import type { ColorMode, EmojiSpec } from '../../config/index.js';
import { COLOR_PREFIX, DEFAULT_BUTTON_COLORS, EMOJI } from '../../config/index.js';

let cache = new Map<string, unknown>();
let loaded = false;

export async function refreshSettings(): Promise<void> {
  cache = await getAllSettings();
  loaded = true;
}

export async function ensureLoaded(): Promise<void> {
  if (!loaded) await refreshSettings();
}

/**
 * A launch price that reverts on its own.
 *
 * A launch that has to be switched back by hand is a launch that gets
 * forgotten, and a shop that still advertises "ends Dec 25" in January
 * looks careless. The product carries its launch price as its real price
 * and this records what to go back to and when.
 */
export type LaunchPromo = {
  regular_price: number;
  /** ISO timestamp; once past, the regular price is restored. */
  ends_at: string;
};

function launchKey(productId: number): string {
  return `product.launch.${productId}`;
}

export function getLaunchPromo(productId: number): LaunchPromo | null {
  const raw = cache.get(launchKey(productId));
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const l = raw as LaunchPromo;
  if (typeof l.regular_price !== 'number' || typeof l.ends_at !== 'string') return null;
  if (Number.isNaN(Date.parse(l.ends_at))) return null;
  return l;
}

export function listLaunchPromos(): Array<{ productId: number; promo: LaunchPromo }> {
  const out: Array<{ productId: number; promo: LaunchPromo }> = [];
  for (const [key] of cache.entries()) {
    if (!key.startsWith('product.launch.')) continue;
    const productId = Number(key.slice('product.launch.'.length));
    if (!Number.isFinite(productId)) continue;
    const promo = getLaunchPromo(productId);
    if (promo) out.push({ productId, promo });
  }
  return out;
}

export async function setLaunchPromo(
  productId: number,
  promo: LaunchPromo | null,
  updated_by?: number,
): Promise<void> {
  await setSetting(launchKey(productId), promo, updated_by);
  cache.set(launchKey(productId), promo);
}

/**
 * Buyers waiting for a sold-out product to come back.
 *
 * A buyer who reaches an empty product is the most motivated buyer there
 * is, and until now the shop had nothing to offer them. The list is
 * cleared as soon as it is notified, so nobody is told twice about one
 * restock.
 */
function restockKey(productId: number): string {
  return `restock.${productId}`;
}

export function getRestockWatchers(productId: number): number[] {
  const raw = cache.get(restockKey(productId));
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
}

export async function addRestockWatcher(
  productId: number,
  telegramId: number,
): Promise<number> {
  const current = getRestockWatchers(productId);
  if (current.includes(telegramId)) return current.length;
  const next = [...current, telegramId];
  await setSetting(restockKey(productId), next);
  cache.set(restockKey(productId), next);
  return next.length;
}

export async function clearRestockWatchers(productId: number): Promise<void> {
  await setSetting(restockKey(productId), []);
  cache.set(restockKey(productId), []);
}

/**
 * Discount codes a buyer types at checkout.
 *
 * Kept as `coupon.<CODE>` in settings rather than a table of its own,
 * for the same reason as the other shop extras: the row is jsonb and
 * already cached, so a launch code needs no migration. Redemptions are
 * counted on the row itself, which is enough for codes measured in
 * hundreds; a code with no limit never writes on redemption at all.
 */
export type Coupon = {
  code: string;
  /** Percent off the line total, 1-100. Mutually exclusive with amount_off. */
  percent_off?: number;
  /** Flat amount off the line total. */
  amount_off?: number;
  /** Minimum line total before the code applies. */
  min_total?: number;
  /** Total redemptions allowed across all buyers; omit for unlimited. */
  max_uses?: number;
  used?: number;
  /** ISO date after which the code stops working; omit for no expiry. */
  expires_at?: string;
  /** Limit to these product ids; omit to allow any product. */
  product_ids?: number[];
  active?: boolean;
};

function couponKey(code: string): string {
  return `coupon.${code.trim().toUpperCase()}`;
}

export function getCoupon(code: string): Coupon | null {
  const raw = cache.get(couponKey(code));
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const c = raw as Coupon;
  if (typeof c.code !== 'string') return null;
  return c;
}

export function listCoupons(): Coupon[] {
  const out: Coupon[] = [];
  for (const [key, value] of cache.entries()) {
    if (!key.startsWith('coupon.')) continue;
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const c = value as Coupon;
      if (typeof c.code === 'string') out.push(c);
    }
  }
  return out.sort((a, b) => a.code.localeCompare(b.code));
}

export async function saveCoupon(c: Coupon, updated_by?: number): Promise<void> {
  const row = { ...c, code: c.code.trim().toUpperCase() };
  await setSetting(couponKey(row.code), row, updated_by);
  cache.set(couponKey(row.code), row);
}

export async function deleteCoupon(code: string, updated_by?: number): Promise<void> {
  await setSetting(couponKey(code), null, updated_by);
  cache.set(couponKey(code), null);
}

export type CouponCheck =
  | { ok: true; coupon: Coupon; discount: number }
  | { ok: false; reason: string };

/**
 * Validate a code against one line and work out what it takes off.
 * Every rejection names its own reason so the buyer is told why.
 */
export function checkCoupon(args: {
  code: string;
  productId: number;
  lineTotal: number;
}): CouponCheck {
  const c = getCoupon(args.code);
  if (!c || c.active === false) return { ok: false, reason: 'That code is not valid.' };
  if (c.expires_at && Date.parse(c.expires_at) < Date.now()) {
    return { ok: false, reason: 'That code has expired.' };
  }
  if (typeof c.max_uses === 'number' && (c.used ?? 0) >= c.max_uses) {
    return { ok: false, reason: 'That code has been fully redeemed.' };
  }
  if (c.product_ids && c.product_ids.length > 0 && !c.product_ids.includes(args.productId)) {
    return { ok: false, reason: 'That code does not apply to this product.' };
  }
  if (typeof c.min_total === 'number' && args.lineTotal < c.min_total) {
    return { ok: false, reason: `That code needs a total of at least $${c.min_total}.` };
  }
  const raw =
    typeof c.percent_off === 'number'
      ? (args.lineTotal * c.percent_off) / 100
      : (c.amount_off ?? 0);
  // Never discount below zero, and never hand back more than the line.
  const discount = Math.max(0, Math.min(args.lineTotal, +raw.toFixed(2)));
  if (discount <= 0) return { ok: false, reason: 'That code takes nothing off this order.' };
  return { ok: true, coupon: c, discount };
}

/** Count one redemption. A code with no cap keeps no counter. */
export async function redeemCoupon(code: string): Promise<void> {
  const c = getCoupon(code);
  if (!c || typeof c.max_uses !== 'number') return;
  await saveCoupon({ ...c, used: (c.used ?? 0) + 1 });
}

/**
 * Pictures a product shows on its page: a cover photo, and an optional
 * demo video behind a button.
 *
 * Stored as `product.media.<productId>` for the same reason as the
 * delivery files: the settings row is jsonb and already cached, so this
 * needs no migration.
 */
export type ProductMedia = {
  cover_file_id?: string;
  demo_file_id?: string;
  /** Telegram sends a soundless mp4 as an animation, which needs its own send call. */
  demo_kind?: 'video' | 'animation';
};

function mediaKey(productId: number): string {
  return `product.media.${productId}`;
}

export function getProductMedia(productId: number): ProductMedia {
  const raw = cache.get(mediaKey(productId));
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const m = raw as ProductMedia;
  return {
    cover_file_id: typeof m.cover_file_id === 'string' ? m.cover_file_id : undefined,
    demo_file_id: typeof m.demo_file_id === 'string' ? m.demo_file_id : undefined,
    demo_kind: m.demo_kind === 'animation' ? 'animation' : m.demo_kind === 'video' ? 'video' : undefined,
  };
}

export async function setProductMedia(
  productId: number,
  patch: ProductMedia,
  updated_by?: number,
): Promise<ProductMedia> {
  const next = { ...getProductMedia(productId), ...patch };
  // An explicit undefined clears that slot rather than merging the old value.
  for (const k of Object.keys(patch) as (keyof ProductMedia)[]) {
    if (patch[k] === undefined) delete next[k];
  }
  await setSetting(mediaKey(productId), next, updated_by);
  cache.set(mediaKey(productId), next);
  return next;
}

/**
 * Files a product delivers automatically after payment.
 *
 * The shop could only deliver text payloads from `product_items`, so a
 * digital download (a zip, a .skill) had no way to be fulfilled and the
 * order fell through to the manual-delivery placeholder. Each entry is a
 * Telegram file_id captured once when the admin uploads the file to the
 * bot, so delivery re-sends it without uploading anything and is instant.
 *
 * Stored as `product.delivery_files.<productId>` rather than in a table of
 * its own: the settings row is jsonb, already cached at boot, and a handful
 * of products needs no migration.
 */
export type ProductDeliveryFile = {
  file_id: string;
  /** Stable across re-uploads; used to avoid attaching the same file twice. */
  file_uid?: string;
  file_name: string;
  file_size?: number;
};

function deliveryFilesKey(productId: number): string {
  return `product.delivery_files.${productId}`;
}

export function getProductDeliveryFiles(productId: number): ProductDeliveryFile[] {
  const raw = cache.get(deliveryFilesKey(productId));
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (f): f is ProductDeliveryFile =>
      typeof f === 'object' &&
      f !== null &&
      typeof (f as ProductDeliveryFile).file_id === 'string' &&
      typeof (f as ProductDeliveryFile).file_name === 'string',
  );
}

export function productHasDeliveryFiles(productId: number): boolean {
  return getProductDeliveryFiles(productId).length > 0;
}

export async function setProductDeliveryFiles(
  productId: number,
  files: ProductDeliveryFile[],
  updated_by?: number,
): Promise<void> {
  const key = deliveryFilesKey(productId);
  if (files.length === 0) {
    await setSetting(key, [], updated_by);
    cache.set(key, []);
    return;
  }
  await setSetting(key, files, updated_by);
  cache.set(key, files);
}

/** Append one file, replacing any earlier upload of the same file. */
export async function addProductDeliveryFile(
  productId: number,
  file: ProductDeliveryFile,
  updated_by?: number,
): Promise<ProductDeliveryFile[]> {
  const current = getProductDeliveryFiles(productId).filter((f) =>
    file.file_uid ? f.file_uid !== file.file_uid : f.file_name !== file.file_name,
  );
  const next = [...current, file];
  await setProductDeliveryFiles(productId, next, updated_by);
  return next;
}

/** Override a text by i18n key â€” `text.<key>` in settings table. */
export function getTextOverride(key: string): string | undefined {
  const v = cache.get(`text.${key}`);
  return typeof v === 'string' ? v : undefined;
}

/**
 * Telegram chat that admin / order logs are sent to. Reads the settings
 * table first so the destination can be changed without a redeploy, and
 * falls back to the LOG_CHAT_ID / ORDER_LOG_CHAT_ID env vars.
 *
 * Accepts `@username` and numeric `-100…` ids. An empty value means
 * "not configured" so the caller walks its own fallback chain.
 */
function readChatSetting(key: string): string | undefined {
  const v = cache.get(key);
  if (typeof v === 'number' && Number.isInteger(v)) return String(v);
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  if (trimmed.length === 0) return undefined;
  if (/^(0|off|none|disabled)$/i.test(trimmed)) return undefined;
  return trimmed;
}

export function getLogChatId(): string | undefined {
  return readChatSetting('bot.log_chat_id');
}

export function getOrderLogChatId(): string | undefined {
  return readChatSetting('bot.order_log_chat_id');
}

/** Get color mode for a button key. Falls back to the default. */
export function getButtonColor(key: keyof typeof DEFAULT_BUTTON_COLORS): ColorMode {
  const v = cache.get(`color.${key}`);
  if (typeof v === 'string' && v in COLOR_PREFIX) return v as ColorMode;
  return DEFAULT_BUTTON_COLORS[key];
}

/**
 * Look up the prefix glyph for a color mode. Admins can override the
 * built-in glyph (ðŸ”µðŸŸ¢ðŸ”´ðŸŸ¡) with any custom string via the
 * `color.prefix.<mode>` setting â€” useful for picking different
 * symbols, alternative shapes, or suppressing the glyph entirely
 * (set to an empty string) without losing the underlying Bot API 9.4
 * style.
 */
export function getColorPrefix(mode: ColorMode): string {
  const v = cache.get(`color.prefix.${mode}`);
  if (typeof v === 'string') return v;
  return COLOR_PREFIX[mode];
}

export async function setColorPrefix(
  mode: ColorMode,
  glyph: string,
  updated_by?: number,
): Promise<void> {
  const key = `color.prefix.${mode}`;
  await setSetting(key, glyph, updated_by);
  cache.set(key, glyph);
}

export async function clearColorPrefix(mode: ColorMode): Promise<void> {
  const key = `color.prefix.${mode}`;
  await deleteSetting(key);
  cache.delete(key);
}

/** Get color mode for a state-based key like in_stock / out_of_stock. */
export function getStateColor(key: 'in_stock' | 'out_of_stock'): ColorMode {
  const v = cache.get(`color.${key}`);
  if (typeof v === 'string' && v in COLOR_PREFIX) return v as ColorMode;
  return key === 'in_stock' ? 'blue' : 'red';
}

/**
 * Per-category button color (admin-editable via the Set Color picker).
 * Stored under `color.category.<id>`. Falls back to `'none'` so the
 * product list's normal in-stock blue stays the default until the
 * admin paints a specific category.
 */
export function getCategoryColor(id: number): ColorMode {
  const v = cache.get(`color.category.${id}`);
  if (typeof v === 'string' && v in COLOR_PREFIX) return v as ColorMode;
  return 'none';
}

export function getCategoryDefaultColor(): ColorMode {
  const def = cache.get('color.category.default');
  if (typeof def === 'string' && def in COLOR_PREFIX) return def as ColorMode;
  return 'none';
}

export async function setCategoryColor(
  id: number,
  color: ColorMode,
  updated_by?: number,
): Promise<void> {
  const key = `color.category.${id}`;
  await setSetting(key, color, updated_by);
  cache.set(key, color);
}

export async function setCategoryDefaultColor(
  color: ColorMode,
  updated_by?: number,
): Promise<void> {
  const key = 'color.category.default';
  await setSetting(key, color, updated_by);
  cache.set(key, color);
}

/** Optional per-product catalog button color override. */
export function getProductColor(id: number): ColorMode | undefined {
  const v = cache.get(`color.product.${id}`);
  return typeof v === 'string' && v in COLOR_PREFIX ? (v as ColorMode) : undefined;
}

export async function setProductColor(
  id: number,
  color: ColorMode,
  updated_by?: number,
): Promise<void> {
  const key = `color.product.${id}`;
  await setSetting(key, color, updated_by);
  cache.set(key, color);
}

export async function clearProductColor(id: number): Promise<void> {
  const key = `color.product.${id}`;
  await deleteSetting(key);
  cache.delete(key);
}

export function getEmoji(key: string): EmojiSpec {
  const v = cache.get(`emoji.${key}`);
  if (
    v &&
    typeof v === 'object' &&
    'unicode' in (v as Record<string, unknown>) &&
    'custom_emoji_id' in (v as Record<string, unknown>)
  ) {
    return v as { unicode: string; custom_emoji_id: string };
  }
  if (typeof v === 'string') return v;
  return EMOJI[key] ?? key;
}

export async function setText(key: string, value: string, updated_by?: number): Promise<void> {
  await setSetting(`text.${key}`, value, updated_by);
  cache.set(`text.${key}`, value);
}

export async function setColor(
  key: string,
  color: ColorMode,
  updated_by?: number,
): Promise<void> {
  await setSetting(`color.${key}`, color, updated_by);
  cache.set(`color.${key}`, color);
}

export async function setEmoji(
  key: string,
  unicode: string,
  custom_emoji_id?: string,
  updated_by?: number,
): Promise<void> {
  const value: EmojiSpec = custom_emoji_id ? { unicode, custom_emoji_id } : unicode;
  await setSetting(`emoji.${key}`, value, updated_by);
  cache.set(`emoji.${key}`, value);
}

/** Drop an emoji override so the key falls back to its default. */
export async function clearEmoji(key: string): Promise<void> {
  await deleteSetting(`emoji.${key}`);
  cache.delete(`emoji.${key}`);
}

/**
 * Per-BUTTON premium-emoji icon override (Bot API 9.4
 * `icon_custom_emoji_id`). Stored under its own `btnicon.<key>`
 * namespace â€” separate from the shared `emoji.<key>` map â€” so
 * accidentally-bad `custom_emoji_id` values (e.g. emoji not owned by
 * the bot's owner) can't break the keyboard render path globally.
 *
 * Returns `undefined` when no override is set or the stored value
 * has no premium id (icons require a real `custom_emoji_id`).
 */
export function getButtonIcon(key: string): { unicode: string; custom_emoji_id: string } | undefined {
  const v = cache.get(`btnicon.${key}`);
  if (
    v &&
    typeof v === 'object' &&
    'unicode' in (v as Record<string, unknown>) &&
    'custom_emoji_id' in (v as Record<string, unknown>)
  ) {
    const obj = v as { unicode: string; custom_emoji_id: string };
    if (obj.custom_emoji_id && obj.custom_emoji_id.length > 0) return obj;
  }
  return undefined;
}

export async function setButtonIcon(
  key: string,
  unicode: string,
  custom_emoji_id: string,
  updated_by?: number,
): Promise<void> {
  const value = { unicode, custom_emoji_id };
  await setSetting(`btnicon.${key}`, value, updated_by);
  cache.set(`btnicon.${key}`, value);
}

export async function clearButtonIcon(key: string): Promise<void> {
  await deleteSetting(`btnicon.${key}`);
  cache.delete(`btnicon.${key}`);
}

export function clearLocalCache(): void {
  cache.clear();
  loaded = false;
}

/** Channel URL shown as a direct-join button in the main menu. */
export function getChannelUrl(): string | undefined {
  const v = cache.get('channel.url');
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

export async function setChannelUrl(url: string, updated_by?: number): Promise<void> {
  await setSetting('channel.url', url, updated_by);
  cache.set('channel.url', url);
}

export async function clearChannelUrl(updated_by?: number): Promise<void> {
  await setSetting('channel.url', '', updated_by);
  cache.set('channel.url', '');
}

/**
 * Every channel a user must be a member of before they can use the bot.
 * Stored as a JSON array under `force_join.channels`; falls back to the
 * single legacy `channel.url` value so older installs keep working.
 */
export function getForceJoinChannels(): string[] {
  const raw = cache.get('force_join.channels');
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string' && raw.length > 0
      ? raw.split(/[\s,]+/)
      : [];
  const out = list
    .filter((c): c is string => typeof c === 'string')
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
  if (out.length > 0) return [...new Set(out)];
  const single = getChannelUrl();
  return single ? [single] : [];
}

export async function setForceJoinChannels(
  channels: string[],
  updated_by?: number,
): Promise<void> {
  const list = [...new Set(channels.map((c) => c.trim()).filter((c) => c.length > 0))];
  await setSetting('force_join.channels', list, updated_by);
  cache.set('force_join.channels', list);
  // Keep the legacy single-channel key pointing at the first entry so the
  // main-menu Channel button and any old code path stay consistent.
  if (list[0]) await setChannelUrl(list[0], updated_by);
}

const FORCE_JOIN_PENDING_PREFIX = 'force_join.pending.';

export function isForceJoinPending(telegram_id: number): boolean {
  return cache.get(`${FORCE_JOIN_PENDING_PREFIX}${telegram_id}`) === true;
}

export async function setForceJoinPending(
  telegram_id: number,
  pending: boolean,
): Promise<void> {
  const key = `${FORCE_JOIN_PENDING_PREFIX}${telegram_id}`;
  await setSetting(key, pending, telegram_id);
  cache.set(key, pending);
}

export async function clearForceJoinPending(telegram_id: number): Promise<void> {
  const key = `${FORCE_JOIN_PENDING_PREFIX}${telegram_id}`;
  await deleteSetting(key);
  cache.delete(key);
}

export function getForceJoinEnabled(): boolean {
  const v = cache.get('force_join.enabled');
  if (v === undefined) return true;
  return v === true || v === 'true';
}

export async function setForceJoinEnabled(enabled: boolean, updated_by?: number): Promise<void> {
  await setSetting('force_join.enabled', enabled, updated_by);
  cache.set('force_join.enabled', enabled);
}

export function getApiPriceAlertsEnabled(): boolean {
  const v = cache.get('api_price_alerts.enabled');
  if (v === undefined) return true;
  return v === true || v === 'true';
}

export async function setApiPriceAlertsEnabled(
  enabled: boolean,
  updated_by?: number,
): Promise<void> {
  await setSetting('api_price_alerts.enabled', enabled, updated_by);
  cache.set('api_price_alerts.enabled', enabled);
}

/**
 * Public URL of the email-explanation PDF. When set, the Why Email
 * "Know More" button becomes a URL button that opens the PDF in
 * Telegram's in-app browser. Falls back to env var `EMAIL_PDF_URL`
 * so a sane default can be baked in at deploy time.
 *
 * Admins can set this at runtime via /settext key=`email.pdf_url`.
 */
export function getEmailPdfUrl(): string | null {
  const v = cache.get('email.pdf_url');
  if (typeof v === 'string' && v.length > 0) return v;
  const env = process.env.EMAIL_PDF_URL;
  return env && env.length > 0 ? env : null;
}

/**
 * Direct-message URL for the admin / shop owner. Used by:
 *   - Settings â†’ Redeem Gift Code â†’ "Buy Code" button
 *   - any other screen that wants a 1-tap "contact admin" hop.
 *
 * Resolution order:
 *   1. settings.admin.contact_url (admin-editable via /settext)
 *   2. env ADMIN_CONTACT_URL
 *   3. https://t.me/Nazawalai_helmandi as the documented default.
 */
export function getAdminContactUrl(): string {
  const v = cache.get('admin.contact_url');
  if (typeof v === 'string' && v.length > 0) return v;
  const env = process.env.ADMIN_CONTACT_URL;
  if (env && env.length > 0) return env;
  return 'https://t.me/Nazawalai_helmandi';
}

/**
 * Same as `getAdminContactUrl` but with a `?text=...` param appended
 * so Telegram pre-fills the admin DM's input bar with the given text
 * the moment the user lands in the chat.
 */
export function getAdminContactUrlWithPrefill(text: string): string {
  const base = getAdminContactUrl();
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}text=${encodeURIComponent(text)}`;
}

// ---------------------------------------------------------------------------
//  Bot Tutorial (Settings â†’ Bot Tutorial)
//  Stored under the `bot_tutorial.*` namespace so the admin can edit
//  it via /setsetting (or the dedicated admin flow). Each piece is
//  independently optional â€” a tutorial may be text-only, file-only,
//  or any mix of the four fields.
// ---------------------------------------------------------------------------

export interface BotTutorial {
  text: string | null;
  file_id: string | null;
  file_type: 'photo' | 'video' | 'document' | null;
  url: string | null;
}

function readString(key: string): string | null {
  const v = cache.get(key);
  return typeof v === 'string' && v.length > 0 ? v : null;
}

export function getBotTutorial(): BotTutorial {
  const fileType = readString('bot_tutorial.file_type');
  const file_type =
    fileType === 'photo' || fileType === 'video' || fileType === 'document'
      ? fileType
      : null;
  return {
    text: readString('bot_tutorial.text'),
    file_id: readString('bot_tutorial.file_id'),
    file_type,
    url: readString('bot_tutorial.url'),
  };
}

export async function setBotTutorialField(
  field: keyof BotTutorial,
  value: string | null,
  updated_by?: number,
): Promise<void> {
  const key = `bot_tutorial.${field}`;
  if (value === null || value === '') {
    await deleteSetting(key);
    cache.delete(key);
    return;
  }
  await setSetting(key, value, updated_by);
  cache.set(key, value);
}

// ---------------------------------------------------------------------------
//  Per-payment-method tutorial (admin-editable "Where TXID? / Where Order ID?"
//  card surfaced under every chain/Binance/LTC instruction screen). Stored
//  under the `pay_tutorial.<method_id>.*` namespace so each row in
//  payment_methods carries its own tutorial. Same shape as `BotTutorial`
//  so the rendering helpers can be reused.
// ---------------------------------------------------------------------------

export type PaymentMethodTutorial = BotTutorial;

function methodTutorialKey(methodId: number, field: keyof BotTutorial): string {
  return `pay_tutorial.${methodId}.${field}`;
}

export function getPaymentMethodTutorial(methodId: number): PaymentMethodTutorial {
  const fileType = readString(methodTutorialKey(methodId, 'file_type'));
  const file_type =
    fileType === 'photo' || fileType === 'video' || fileType === 'document'
      ? fileType
      : null;
  return {
    text: readString(methodTutorialKey(methodId, 'text')),
    file_id: readString(methodTutorialKey(methodId, 'file_id')),
    file_type,
    url: readString(methodTutorialKey(methodId, 'url')),
  };
}

export async function setPaymentMethodTutorialField(
  methodId: number,
  field: keyof BotTutorial,
  value: string | null,
  updated_by?: number,
): Promise<void> {
  const key = methodTutorialKey(methodId, field);
  if (value === null || value === '') {
    await deleteSetting(key);
    cache.delete(key);
    return;
  }
  await setSetting(key, value, updated_by);
  cache.set(key, value);
}

/**
 * Drop ALL `pay_tutorial.<methodId>.*` keys when a payment method is
 * deleted by the admin. Keeps the settings table clean.
 */
export async function clearPaymentMethodTutorial(methodId: number): Promise<void> {
  const fields: (keyof BotTutorial)[] = ['text', 'file_id', 'file_type', 'url'];
  for (const f of fields) {
    const key = methodTutorialKey(methodId, f);
    await deleteSetting(key);
    cache.delete(key);
  }
}

export function getPriceListPromoFooter(): string | null {
  return readString('profile.pricelist.promo_footer_override');
}
