import { query } from '../db.js';
import { encrypt, decrypt } from '../lib/crypto.js';
import { log } from '../lib/log.js';
import { getContent } from './content.js';

// Recenze z Google přes oficiální Places API (New).
// – API klíč: v administraci (ukládá se šifrovaně) nebo proměnná prostředí GOOGLE_PLACES_API_KEY.
// – ID místa: v administraci, proměnná GOOGLE_PLACE_ID, jinak se dohledá podle názvu studia a adresy.
// Google přes Places API vrací nejvýš 5 recenzí na jeden dotaz; nové recenze se při každé synchronizaci
// přidávají k už uloženým, takže se jich na webu postupně nasbírá víc.
const KEY = 'google_places_key';
const API = 'https://places.googleapis.com/v1';
const DETAIL_FIELDS = 'id,displayName,formattedAddress,rating,userRatingCount,googleMapsUri,reviews';

let fetchImpl = (...a) => globalThis.fetch(...a);
/** Pro testy: náhrada síťového volání. */
export const setFetch = (fn) => { fetchImpl = fn || ((...a) => globalThis.fetch(...a)); };

export async function getApiKey() {
  const r = (await query(`SELECT value_enc FROM secrets WHERE key = $1`, [KEY])).rows[0];
  if (r) { try { return decrypt(r.value_enc); } catch { /* poškozený záznam → zkusit proměnnou prostředí */ } }
  return process.env.GOOGLE_PLACES_API_KEY || null;
}
export async function setApiKey(key) {
  if (!key) { await query(`DELETE FROM secrets WHERE key = $1`, [KEY]); return; }
  await query(`INSERT INTO secrets (key, value_enc) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value_enc = EXCLUDED.value_enc, updated_at = now()`, [KEY, encrypt(key)]);
}
const keySource = async () => {
  const r = (await query(`SELECT 1 FROM secrets WHERE key = $1`, [KEY])).rows[0];
  return r ? 'admin' : process.env.GOOGLE_PLACES_API_KEY ? 'env' : null;
};

export async function getPlace() {
  return (await query(`SELECT * FROM review_place WHERE id = 1`)).rows[0] || { place_id: '' };
}
/** Ruční nastavení ID místa (prázdné = znovu dohledat automaticky). */
export async function setPlaceId(placeId) {
  await query(`UPDATE review_place SET place_id = $1, place_name = '', place_address = '' WHERE id = 1`, [placeId || '']);
}
const effectivePlaceId = (place) => process.env.GOOGLE_PLACE_ID || place.place_id || '';

export const writeReviewUrl = (placeId) => (placeId ? `https://search.google.com/local/writereview?placeid=${encodeURIComponent(placeId)}` : '');
/**
 * Odkaz pro tlačítko „Napsat recenzi na Google“ (vždy nějaký):
 * 1) odkaz z Profilu firmy (Získat více recenzí → g.page/r/…/review), 2) formulář podle ID místa,
 * 3) jinak studio v Mapách Google – tam je tlačítko „Napsat recenzi“ hned u profilu.
 */
export function reviewLink(content, placeId) {
  const custom = String(content.google_review_url || '').trim();
  if (/^https:\/\/[^\s]+$/i.test(custom)) return custom;
  if (placeId) return writeReviewUrl(placeId);
  const q = ['HASNAILS', content.contact_address].filter(Boolean).join(' ');
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`;
}

async function gfetch(url, { key, fields, method = 'GET', body } = {}) {
  const res = await fetchImpl(url, {
    method,
    headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': fields, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google Places API ${res.status}: ${data?.error?.message || 'neznámá chyba'}`);
  return data;
}

/** Dohledá místo podle názvu studia a adresy z „Obsah webu“. */
export async function findPlace(key) {
  const c = await getContent();
  const textQuery = ['HASNAILS', c.contact_address].filter(Boolean).join(' ');
  const data = await gfetch(`${API}/places:searchText`, {
    key, method: 'POST', fields: 'places.id,places.displayName,places.formattedAddress',
    body: { textQuery, languageCode: 'cs', regionCode: 'CZ', maxResultCount: 5 },
  });
  const list = data.places || [];
  const hit = list.find((p) => /has\s*nails/i.test(p.displayName?.text || '')) || list[0];
  if (!hit) throw new Error(`Místo „${textQuery}“ se na Googlu nenašlo – zadejte ID místa ručně.`);
  return hit.id;
}

/** Převod recenze z odpovědi Places API na řádek tabulky. Recenze bez hodnocení se přeskočí. */
export function mapReview(r) {
  const rating = Math.round(Number(r?.rating));
  if (!r?.name || !(rating >= 1 && rating <= 5)) return null;
  const a = r.authorAttribution || {};
  const httpsOnly = (u) => (typeof u === 'string' && /^https:\/\//i.test(u) ? u : '');
  const published = r.publishTime ? new Date(r.publishTime) : null;
  return {
    external_id: String(r.name).slice(0, 300),
    author_name: String(a.displayName || 'Zákaznice Google').slice(0, 120),
    author_url: httpsOnly(a.uri),
    author_photo: httpsOnly(a.photoUri),
    rating,
    // původní znění (ne strojový překlad); u českých recenzí je to totéž
    body: String(r.originalText?.text || r.text?.text || '').trim().slice(0, 5000),
    review_url: httpsOnly(r.googleMapsUri),
    published_at: published && !Number.isNaN(published.getTime()) ? published.toISOString() : null,
  };
}

/**
 * Uloží recenzi. Stejná recenze může přijít z Places API i z Takeoutu (každý zdroj má jiné ID) –
 * pokud už existuje recenze od stejné autorky se stejným hodnocením a datem (± 3 dny), jen se doplní chybějící údaje.
 * Skrytí na webu (is_visible) se nikdy nemění.
 */
export async function upsertReview(r) {
  const byId = await query(
    `UPDATE reviews SET author_name = $2, author_url = COALESCE(NULLIF($3, ''), author_url), author_photo = COALESCE(NULLIF($4, ''), author_photo),
       rating = $5, body = COALESCE(NULLIF($6, ''), body), review_url = COALESCE(NULLIF($7, ''), review_url),
       published_at = COALESCE($8, published_at), last_seen_at = now()
     WHERE source = 'google' AND external_id = $1 RETURNING id`,
    [r.external_id, r.author_name, r.author_url, r.author_photo, r.rating, r.body, r.review_url, r.published_at]);
  if (byId.rowCount) return 'updated';
  if (r.published_at) {
    const twin = await query(
      `UPDATE reviews SET author_url = COALESCE(NULLIF(author_url, ''), $4), author_photo = COALESCE(NULLIF(author_photo, ''), $5),
         body = COALESCE(NULLIF(body, ''), $6), review_url = COALESCE(NULLIF(review_url, ''), $7), last_seen_at = now()
       WHERE id = (SELECT id FROM reviews WHERE lower(author_name) = lower($1) AND rating = $2 AND published_at IS NOT NULL
                   AND abs(extract(epoch FROM (published_at - $3::timestamptz))) < 3 * 86400 ORDER BY id LIMIT 1)
       RETURNING id`,
      [r.author_name, r.rating, r.published_at, r.author_url, r.author_photo, r.body, r.review_url]);
    if (twin.rowCount) return 'merged';
  }
  await query(
    `INSERT INTO reviews (source, external_id, author_name, author_url, author_photo, rating, body, review_url, published_at)
     VALUES ('google', $1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (source, external_id) DO NOTHING`,
    [r.external_id, r.author_name, r.author_url, r.author_photo, r.rating, r.body, r.review_url, r.published_at]);
  return 'inserted';
}

// ---- Import z Google Takeout (Google Business Profile → reviews.json) ----
const STARS = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };
/** Google k cizojazyčným recenzím přidává překlad – na web jde původní znění. */
export function originalComment(c) {
  const t = String(c || '').replace(/\r\n/g, '\n');
  const orig = t.indexOf('(Original)');
  if (orig >= 0) return t.slice(orig + '(Original)'.length).trim();
  const tr = t.indexOf('(Translated by Google)');
  if (tr > 0) return t.slice(0, tr).trim();
  return t.trim();
}
/** Převod recenze z Takeoutu (formát Google Business Profile: starRating „FIVE“, reviewer, comment, createTime). */
export function mapTakeoutReview(r) {
  const rating = STARS[String(r?.starRating || '').toUpperCase()] ?? Math.round(Number(r?.starRating));
  const id = r?.name || r?.reviewId;
  if (!id || !(rating >= 1 && rating <= 5)) return null;
  const rv = r.reviewer || {};
  const anon = Boolean(rv.isAnonymous) || !rv.displayName;
  const t = new Date(r.createTime || r.updateTime || '');
  const photo = typeof rv.profilePhotoUrl === 'string' && /^https:\/\//i.test(rv.profilePhotoUrl) ? rv.profilePhotoUrl : '';
  return {
    external_id: `gbp:${String(id)}`.slice(0, 300),
    author_name: anon ? 'Zákaznice Google' : String(rv.displayName).slice(0, 120),
    author_url: '',
    author_photo: anon ? '' : photo,
    rating,
    body: originalComment(r.comment).slice(0, 5000),
    review_url: '',
    published_at: Number.isNaN(t.getTime()) ? null : t.toISOString(),
  };
}
export async function importTakeout(list) {
  const out = { inserted: 0, updated: 0, merged: 0, skipped: 0 };
  for (const raw of list) {
    const r = mapTakeoutReview(raw);
    if (!r) { out.skipped += 1; continue; }
    out[await upsertReview(r)] += 1;
  }
  return out;
}

/** Stáhne aktuální data z Googlu a uloží je. Nové recenze se přidají, stávající aktualizují, skrytí zůstává. */
export async function syncReviews() {
  const key = await getApiKey();
  if (!key) return { skipped: true };
  const place = await getPlace();
  try {
    let placeId = effectivePlaceId(place);
    if (!placeId) {
      placeId = await findPlace(key);
      await query(`UPDATE review_place SET place_id = $1 WHERE id = 1`, [placeId]);
    }
    const d = await gfetch(`${API}/places/${encodeURIComponent(placeId)}?languageCode=cs&regionCode=CZ`, { key, fields: DETAIL_FIELDS });
    const rows = (d.reviews || []).map(mapReview).filter(Boolean);
    for (const r of rows) await upsertReview(r);
    await query(
      `UPDATE review_place SET place_name = $1, place_address = $2, rating = $3, total = $4, maps_url = $5, synced_at = now(), last_error = '' WHERE id = 1`,
      [d.displayName?.text || '', d.formattedAddress || '', Number.isFinite(d.rating) ? d.rating : null,
        Number.isInteger(d.userRatingCount) ? d.userRatingCount : null, typeof d.googleMapsUri === 'string' ? d.googleMapsUri : ''],
    );
    return { ok: true, fetched: rows.length };
  } catch (err) {
    await query(`UPDATE review_place SET last_error = $1 WHERE id = 1`, [String(err.message).slice(0, 500)]);
    log.warn('Synchronizace recenzí z Google selhala', err);
    throw err;
  }
}

/** Data pro web: jen viditelné recenze, nejnovější první. */
export async function publicReviews() {
  const [place, content] = await Promise.all([getPlace(), getContent()]);
  const placeId = effectivePlaceId(place);
  const rows = (await query(
    `SELECT id, author_name, author_url, author_photo, rating, body, review_url, published_at
     FROM reviews WHERE is_visible ORDER BY published_at DESC NULLS LAST, id DESC LIMIT 40`)).rows;
  // bez propojení s Places API (jen import z Takeoutu) se souhrn spočítá z uložených recenzí
  let { rating = null, total = null } = place;
  if (rating == null) {
    const a = (await query(`SELECT avg(rating)::float8 AS r, count(*)::int AS n FROM reviews`)).rows[0];
    if (a?.n) { rating = Math.round(a.r * 10) / 10; total = a.n; }
  }
  return {
    rating: rating ?? null,
    total: total ?? null,
    maps_url: place.maps_url || '',
    write_url: reviewLink(content, placeId),
    reviews: rows,
  };
}

/** Přehled pro administraci. */
export async function adminReviews() {
  const [place, content] = await Promise.all([getPlace(), getContent()]);
  const rows = (await query(
    `SELECT id, author_name, author_url, rating, body, review_url, published_at, is_visible, first_seen_at
     FROM reviews ORDER BY published_at DESC NULLS LAST, id DESC`)).rows;
  return {
    key_source: await keySource(),
    place_id: effectivePlaceId(place),
    place_id_from_env: Boolean(process.env.GOOGLE_PLACE_ID),
    place_name: place.place_name || '', place_address: place.place_address || '',
    rating: place.rating ?? null, total: place.total ?? null, maps_url: place.maps_url || '',
    synced_at: place.synced_at || null, last_error: place.last_error || '',
    write_url: reviewLink(content, effectivePlaceId(place)),
    review_link: content.google_review_url || '',
    reviews: rows,
  };
}

export async function setVisible(id, visible) {
  const r = await query(`UPDATE reviews SET is_visible = $2 WHERE id = $1 RETURNING id`, [id, visible]);
  return r.rowCount > 0;
}
