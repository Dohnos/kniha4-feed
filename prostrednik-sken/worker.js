/**
 * Kniha4U Sken – přihlášení do aplikace a ceny z Trhu knih (Cloudflare Worker).
 *
 *   POST /prihlaseni  { jmeno, heslo }     → { token, plati }   (plati = ms od roku 1970)
 *   GET  /ceny?ean=…  Authorization: Bearer → { nalezeno, odkaz, nazev, nabidky: [{ cena, vase }], antikvariat }
 *
 * Jméno a heslo jsou jen v Cloudflare (tajné proměnné SKEN_JMENO a SKEN_HESLO), nikdy v kódu.
 * Token se podepisuje klíčem z hesla – změna hesla tedy odhlásí všechny telefony.
 */

const PLATNOST = 90 * 24 * 3600 * 1000; // 90 dní
const text = new TextEncoder();

const hex = (data) => [...new Uint8Array(data)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function podpis(env, zprava) {
  const klic = await crypto.subtle.importKey("raw", text.encode(`${env.SKEN_JMENO}\n${env.SKEN_HESLO}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", klic, text.encode(zprava)));
}

/** Porovnání bez úniku přes čas: porovnávají se stejně dlouhé podpisy, vždy celé. */
async function stejne(env, a, b) {
  const [x, y] = await Promise.all([podpis(env, `=${a}`), podpis(env, `=${b}`)]);
  let rozdil = 0;
  for (let i = 0; i < x.length; i++) rozdil |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return rozdil === 0;
}

async function prihlasen(pozadavek, env) {
  const [, plati, kod] = (pozadavek.headers.get("Authorization") ?? "").match(/^Bearer (\d{13})\.([0-9a-f]{64})$/) ?? [];
  return Boolean(kod) && Number(plati) > Date.now() && (await stejne(env, kod, await podpis(env, `token ${plati}`)));
}

/** ISBN-10 i 13 → ISBN-13; cokoli jiného → "". */
export function naIsbn13(vstup) {
  const c = String(vstup).replace(/[^0-9Xx]/g, "").toUpperCase();
  if (/^97[89]\d{10}$/.test(c)) return c;
  if (!/^\d{9}[\dX]$/.test(c)) return "";
  const zaklad = `978${c.slice(0, 9)}`;
  const soucet = [...zaklad].reduce((s, z, i) => s + Number(z) * (i % 2 ? 3 : 1), 0);
  return zaklad + ((10 - (soucet % 10)) % 10);
}

const cislo = (s) => Number(String(s).replace(/&nbsp;|\D/g, "")) || 0;

/** Nabídky ze stránky knihy na Trhu knih (strukturovaná data schema.org). null = stránka jiné knihy. */
export function nabidkyZeStranky(html, isbn, prodejce) {
  for (const [, json] of html.matchAll(/<script[^>]*ld\+json[^>]*>([\s\S]*?)<\/script>/g)) {
    let kniha;
    try {
      kniha = JSON.parse(json);
    } catch {
      continue;
    }
    if (kniha?.["@type"] !== "Book") continue;
    // Hledání neznámého kódu občas otevře cizí knihu – ISBN musí být v datech, nebo v přehledu vydání na stránce.
    const kody = [kniha.isbn, ...(html.match(/\b(?:97[89][- ]?)?\d[\d -]{7,14}[\dXx]\b/g) ?? [])];
    if (!kody.some((k) => naIsbn13(k ?? "") === isbn)) return null;
    const nabidky = (kniha.offers?.offers ?? [])
      .filter((n) => n.priceCurrency === "CZK" && Number(n.price) > 0)
      .map((n) => ({ cena: Math.round(Number(n.price)), vase: n.seller?.name === prodejce }))
      .sort((a, b) => a.cena - b.cena);
    const antikvariat = html.match(/class="bookstore-item"[\s\S]{0,400}?<strong>([^<]*)<\/strong>[\s\S]{0,300}?alt="([^"]*)"/);
    return {
      nazev: String(kniha.name ?? ""),
      nabidky,
      antikvariat: antikvariat && cislo(antikvariat[1]) ? { nazev: antikvariat[2], cena: cislo(antikvariat[1]) } : null,
    };
  }
  return null;
}

async function ceny(isbn, env) {
  const hledani = `https://www.trhknih.cz/hledat?q=${isbn}`;
  const o = await fetch(hledani, {
    headers: { "User-Agent": "Kniha4U-Sken/1.0 (+https://kniha4u.cz)", "Accept-Language": "cs" },
    signal: AbortSignal.timeout(15_000),
    cf: { cacheTtl: 1800, cacheEverything: true },
  });
  if (!o.ok) throw new Error(`Trh knih: ${o.status}`);
  const data = nabidkyZeStranky(await o.text(), isbn, env.PRODEJCE);
  return data
    ? { nalezeno: true, odkaz: o.url.startsWith("https://www.trhknih.cz/") ? o.url : hledani, ...data }
    : { nalezeno: false, odkaz: hledani, nazev: "", nabidky: [], antikvariat: null };
}

export default {
  async fetch(pozadavek, env) {
    const puvod = pozadavek.headers.get("Origin") ?? "";
    const hlavicky = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", Vary: "Origin" };
    if ((env.WEBY ?? "").split(",").includes(puvod)) hlavicky["Access-Control-Allow-Origin"] = puvod;
    const odpoved = (data, stav = 200) => new Response(JSON.stringify(data), { status: stav, headers: hlavicky });

    if (pozadavek.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { ...hlavicky, "Access-Control-Allow-Methods": "GET, POST", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Max-Age": "86400" } });
    }
    if (!env.SKEN_JMENO || !env.SKEN_HESLO) return odpoved({ chyba: "V Cloudflare chybí SKEN_JMENO nebo SKEN_HESLO" }, 503);

    const url = new URL(pozadavek.url);
    if (url.pathname === "/prihlaseni" && pozadavek.method === "POST") {
      const ip = pozadavek.headers.get("CF-Connecting-IP") ?? "";
      if (env.POKUSY && !(await env.POKUSY.limit({ key: ip })).success) return odpoved({ chyba: "Moc pokusů – zkuste to za minutu" }, 429);
      const { jmeno = "", heslo = "" } = (await pozadavek.json().catch(() => null)) ?? {};
      const [j, h] = await Promise.all([stejne(env, String(jmeno).trim().toLowerCase(), env.SKEN_JMENO.trim().toLowerCase()), stejne(env, String(heslo), env.SKEN_HESLO)]);
      if (!j || !h) return odpoved({ chyba: "Nesprávné jméno nebo heslo" }, 401);
      const plati = Date.now() + PLATNOST;
      return odpoved({ token: `${plati}.${await podpis(env, `token ${plati}`)}`, plati });
    }
    if (url.pathname === "/ceny" && pozadavek.method === "GET") {
      if (!(await prihlasen(pozadavek, env))) return odpoved({ chyba: "Přihlaste se" }, 401);
      const isbn = naIsbn13(url.searchParams.get("ean") ?? "");
      if (!isbn) return odpoved({ chyba: "Kód není ISBN" }, 400);
      try {
        return odpoved(await ceny(isbn, env));
      } catch {
        return odpoved({ chyba: "Trh knih teď neodpovídá" }, 502);
      }
    }
    return odpoved({ chyba: "Neznámá adresa" }, 404);
  },
};
