import { query } from '../db.js';
import { encrypt, decrypt } from '../lib/crypto.js';
import { log } from '../lib/log.js';

// Oficiální Instagram API (Instagram API s přihlášením přes Instagram – účet musí být firemní nebo tvůrce).
// Token se vkládá v administraci a ukládá šifrovaně. Bez tokenu web zobrazuje vlastní galerii + odkaz na Instagram.
const KEY = 'instagram_token';
let cache = { at: 0, posts: [] };

export async function getToken() {
  const r = (await query(`SELECT value_enc FROM secrets WHERE key = $1`, [KEY])).rows[0];
  if (!r) return null;
  try { return decrypt(r.value_enc); } catch { return null; }
}
export async function setToken(token) {
  status = { ok: null, at: null, error: '', count: 0, account: '' };
  if (!token) { await query(`DELETE FROM secrets WHERE key = $1`, [KEY]); cache = { at: 0, posts: [] }; return; }
  await query(`INSERT INTO secrets (key, value_enc) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value_enc = EXCLUDED.value_enc, updated_at = now()`, [KEY, encrypt(token)]);
  cache = { at: 0, posts: [] };
}
export const instagramConfigured = async () => Boolean(await getToken());

// Stav posledního pokusu – zobrazuje se v administraci, aby bylo vidět, proč se fotky nenačítají.
let status = { ok: null, at: null, error: '', count: 0, account: '' };
export const instagramStatus = () => ({ ...status });
const FIELDS = 'id,caption,media_type,media_url,thumbnail_url,permalink,timestamp';
const isFacebookToken = (t) => /^EAA/.test(t);

async function gget(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const e = data.error || {};
    const hint = e.code === 190 ? ' – token je neplatný nebo vypršel, vygenerujte nový.' : e.code === 10 || e.code === 200 ? ' – token nemá potřebná oprávnění.' : '';
    throw new Error(`Instagram API ${res.status}${e.message ? `: ${e.message}` : ''}${hint}`);
  }
  return data;
}

/**
 * Stáhne příspěvky. Funguje s oběma typy tokenu:
 * – token z „Instagram API s přihlášením přes Instagram“ (začíná IG…) → graph.instagram.com/me/media
 * – token z „Instagram API s přihlášením přes Facebook“ (začíná EAA…) → najde se instagramový účet propojený s FB stránkou
 */
export async function fetchPosts(token) {
  let media; let account = '';
  if (!isFacebookToken(token)) {
    media = await gget(`https://graph.instagram.com/me/media?${new URLSearchParams({ fields: FIELDS, limit: '9', access_token: token })}`);
    try { account = (await gget(`https://graph.instagram.com/me?${new URLSearchParams({ fields: 'username', access_token: token })}`)).username || ''; } catch { /* jen informativní */ }
  } else {
    const fb = 'https://graph.facebook.com';
    let ig = null;
    try { ig = (await gget(`${fb}/me?${new URLSearchParams({ fields: 'instagram_business_account{id,username}', access_token: token })}`)).instagram_business_account; } catch { /* token uživatele, ne stránky */ }
    if (!ig) {
      const pages = await gget(`${fb}/me/accounts?${new URLSearchParams({ fields: 'instagram_business_account{id,username}', access_token: token })}`);
      ig = (pages.data || []).map((p) => p.instagram_business_account).find(Boolean);
    }
    if (!ig) throw new Error('K tokenu z Facebooku není připojený žádný firemní instagramový účet (Instagram musí být propojený s Facebook stránkou a token musí mít oprávnění instagram_basic a pages_show_list).');
    account = ig.username || '';
    media = await gget(`${fb}/${ig.id}/media?${new URLSearchParams({ fields: FIELDS, limit: '9', access_token: token })}`);
  }
  const posts = (media.data || [])
    .map((p) => ({ id: p.id, url: p.media_type === 'VIDEO' ? p.thumbnail_url : p.media_url, permalink: p.permalink, caption: (p.caption || '').slice(0, 140) }))
    .filter((p) => p.url && p.permalink);
  return { posts, account };
}

/** Ověření z administrace – vždy čerstvý dotaz, výsledek se rovnou použije i pro web. */
export async function testInstagram() {
  cache = { at: 0, posts: cache.posts };
  await getPosts();
  return instagramStatus();
}

export async function getPosts() {
  // úspěch se drží 30 min, neúspěch 5 min (ať se Instagram nevolá při každém zobrazení stránky)
  if (Date.now() - cache.at < (status.ok === false ? 5 : 30) * 60_000) return cache.posts;
  const token = await getToken();
  if (!token) return [];
  try {
    const { posts, account } = await fetchPosts(token);
    cache = { at: Date.now(), posts };
    status = { ok: true, at: new Date().toISOString(), error: posts.length ? '' : 'Účet nemá žádné fotky ani videa k zobrazení.', count: posts.length, account };
    return posts;
  } catch (err) {
    log.warn('Načtení Instagramu selhalo', err);
    status = { ok: false, at: new Date().toISOString(), error: String(err.message).slice(0, 500), count: 0, account: '' };
    cache = { at: Date.now(), posts: cache.posts };
    return cache.posts; // poslední známá data, jinak prázdné
  }
}

/** Dlouhodobý token je třeba obnovit nejpozději do 60 dnů. */
export async function refreshToken() {
  const token = await getToken();
  if (!token || isFacebookToken(token)) return { skipped: true };
  const res = await fetch(`https://graph.instagram.com/refresh_access_token?${new URLSearchParams({ grant_type: 'ig_refresh_token', access_token: token })}`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Obnova Instagram tokenu selhala (${res.status})`);
  const data = await res.json();
  if (data.access_token) await setToken(data.access_token);
  return { ok: true };
}
