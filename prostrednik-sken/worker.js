/**
 * Kniha4U Sken – přihlášení do aplikace a ceny z Trhu knih (Cloudflare Worker).
 *
 *   POST /prihlaseni  { jmeno, heslo }     → { token, plati }   (plati = ms od roku 1970)
 *   GET  /ceny?ean=…  Authorization: Bearer → { nalezeno, odkaz, nazev, nabidky: [{ cena, vase }], antikvariat }
 *   GET  /hledej?nazev=…&autor=…&rok=…[&vydani=<id>]  Authorization: Bearer   (kniha bez ISBN)
 *        → { vybrane, vydani, jina, ceny, odkaz }
 *        vybrane = jediné vydání, které sedí názvem, autorem i rokem (nebo to z `vydani`), jinak null a vybírá uživatel;
 *        vydani = možnosti k výběru, jina = jiná vydání s cenou (jen orientačně), ceny = jako /ceny u vybraného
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

/** Kniha ze stránky na Trhu knih (strukturovaná data schema.org). */
function knihaZeStranky(html) {
  for (const [, json] of html.matchAll(/<script[^>]*ld\+json[^>]*>([\s\S]*?)<\/script>/g)) {
    let kniha;
    try {
      kniha = JSON.parse(json);
    } catch {
      continue;
    }
    if (kniha?.["@type"] === "Book") return kniha;
  }
  return null;
}

/** Ceny ze stránky knihy: nabídky lidí (od nejlevnější) a případně antikvariát. */
function cenyZeStranky(html, kniha, prodejce) {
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

/** Ceny knihy s ISBN. null = stránka jiné knihy. */
export function nabidkyZeStranky(html, isbn, prodejce) {
  const kniha = knihaZeStranky(html);
  if (!kniha) return null;
  // Hledání neznámého kódu občas otevře cizí knihu – ISBN musí být v datech, nebo v přehledu vydání na stránce.
  const kody = [kniha.isbn, ...(html.match(/\b(?:97[89][- ]?)?\d[\d -]{7,14}[\dXx]\b/g) ?? [])];
  return kody.some((k) => naIsbn13(k ?? "") === isbn) ? cenyZeStranky(html, kniha, prodejce) : null;
}

const TRH = "https://www.trhknih.cz";

async function stahni(adresa) {
  const o = await fetch(adresa, {
    headers: { "User-Agent": "Kniha4U-Sken/1.0 (+https://kniha4u.cz)", "Accept-Language": "cs" },
    signal: AbortSignal.timeout(15_000),
    cf: { cacheTtl: 1800, cacheEverything: true },
  });
  if (!o.ok) throw new Error(`Trh knih: ${o.status}`);
  return o;
}

async function ceny(isbn, env) {
  const hledani = `${TRH}/hledat?q=${isbn}`;
  const o = await stahni(hledani);
  const data = nabidkyZeStranky(await o.text(), isbn, env.PRODEJCE);
  return data
    ? { nalezeno: true, odkaz: o.url.startsWith("https://www.trhknih.cz/") ? o.url : hledani, ...data }
    : { nalezeno: false, odkaz: hledani, nazev: "", nabidky: [], antikvariat: null };
}

/* ---------- kniha bez ISBN: podle názvu, autora a roku ---------- */

const normalizuj = (t) => String(t ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const bezZnacek = (t) =>
  String(t ?? "").replace(/<[^>]+>/g, " ").replace(/&#x([0-9a-f]+);/gi, (_, k) => String.fromCodePoint(parseInt(k, 16))).replace(/&#(\d+);/g, (_, k) => String.fromCodePoint(Number(k)))
    .replace(/&nbsp;/g, " ").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

/** Vydání z výsledků hledání (stejné čtení stránky má i aplikace v PC – lib/internet.mjs, vydaniTrhKnih). */
export function vydaniZHledani(html) {
  return html.split('class="row serp-item"').slice(1).map((blok) => {
    const odkaz = blok.match(/<p>\s*<a href="\/kniha\/([a-z0-9]{4,20})">([^<]+)<\/a>/);
    if (!odkaz) return null;
    const odstavec = blok.match(/<p>([\s\S]*?)<\/p>/)?.[1] ?? "";
    const em = [...odstavec.matchAll(/<em>([^<]*)<\/em>/g)].map((m) => bezZnacek(m[1]));
    // Řádky (<br>): název, [podtitul], [cena], autor, rok + nakladatel. Holý text = podtitul a autor.
    const text = odstavec.split(/<br\s*\/?>/).map((c) => c.trim()).filter((c) => c && !c.includes("<"));
    const obalka = blok.match(/<img src="(\/cover\/[\w./-]+)"/)?.[1];
    return {
      id: odkaz[1],
      odkaz: `${TRH}/kniha/${odkaz[1]}`,
      nazev: bezZnacek(odkaz[2]),
      podtitul: text.length > 1 ? bezZnacek(text[0]) : "",
      autor: bezZnacek(text.at(-1)),
      rok: em.find((t) => /^\d{4}$/.test(t)) ?? "",
      nakladatel: em.find((t) => !/^\d{4}$/.test(t)) ?? "",
      obalka: obalka ? TRH + obalka : "",
      cena: cislo(blok.match(/ask-count[^>]*>([^<]+)</)?.[1] ?? ""), // nejnižší nabídka, 0 = nikdo nenabízí
    };
  }).filter(Boolean);
}

/** Přesně = název (i s podtitulem) a autor; volně = sedí všechna slova názvu nebo začátek. */
export function porovnej({ nazev, autor }) {
  const hledany = normalizuj(nazev);
  const slova = hledany.split(" ").filter((s) => s.length > 2);
  const jmeno = normalizuj(autor.split(",")[0]).split(" ").filter((s) => s.length > 1);
  const autorSedi = (v) => {
    const jeho = normalizuj(v.autor).split(" ");
    // „Peter Weiss“ i „Weiss Peter“; příjmení samo stačí.
    return !jmeno.length || jeho.includes(jmeno.at(-1)) || jmeno.every((s) => jeho.includes(s));
  };
  return {
    presne: (v) => Boolean(jmeno.length) && autorSedi(v) && [normalizuj(v.nazev), normalizuj(`${v.nazev} ${v.podtitul}`)].includes(hledany),
    volne: (v) => {
      const n = normalizuj(`${v.nazev} ${v.podtitul}`);
      const kratky = normalizuj(v.nazev);
      return autorSedi(v) && (n.startsWith(hledany) || (kratky.length > 3 && hledany.startsWith(kratky)) || (slova.length > 0 && slova.every((s) => n.split(" ").includes(s))));
    },
  };
}

async function hledej({ nazev, autor, rok, id }, env) {
  const prijmeni = autor.split(",")[0].trim().split(/\s+/).at(-1);
  const dotaz = [nazev, prijmeni].filter(Boolean).join(" ");
  const adresa = (q, filtr = "") => `${TRH}/hledat?q=${encodeURIComponent(q)}${filtr}`;
  const najdi = async (q, filtr) => vydaniZHledani(await (await stahni(adresa(q, filtr))).text());
  const { presne, volne } = porovnej({ nazev, autor });

  // Trh knih filtruje podle roku (year) i jen na knihy s nabídkou (chap=1).
  const [vRoce, sCenou, detail] = await Promise.all([
    najdi(dotaz, rok ? `&year=${rok}` : ""),
    najdi(dotaz, "&chap=1").catch(() => []),
    id ? stahni(`${TRH}/kniha/${id}`) : null,
  ]);
  let vydani = vRoce.filter(volne);
  // Jisté je jen jediné vydání se stejným názvem, autorem i rokem – a žádné další podobné z téhož roku.
  const jiste = rok && vydani.length === 1 && vydani[0].rok === rok && presne(vydani[0]) ? vydani[0] : null;
  if (!vydani.length && rok) vydani = (await najdi(dotaz)).filter(volne); // rok nesedí – nabídnout ostatní roky

  const vybrane = id ? vydani.find((v) => v.id === id) ?? { id, odkaz: `${TRH}/kniha/${id}` } : jiste;
  let cenyVybraneho = null;
  if (vybrane) {
    const html = await (detail ?? (await stahni(vybrane.odkaz))).text();
    const kniha = knihaZeStranky(html);
    if (kniha) cenyVybraneho = cenyZeStranky(html, kniha, env.PRODEJCE);
  }
  const blizko = (v) => (rok && v.rok ? Math.abs(Number(v.rok) - Number(rok)) : 0);
  return {
    vybrane,
    vydani: vydani.slice(0, 8),
    jina: sCenou.filter((v) => v.cena && volne(v) && v.id !== vybrane?.id && !(rok && v.rok === rok)).sort((a, b) => blizko(a) - blizko(b)).slice(0, 4).map(({ rok: r, nakladatel, cena, odkaz }) => ({ rok: r, nakladatel, cena, odkaz })),
    ceny: cenyVybraneho,
    odkaz: vybrane?.odkaz ?? adresa(dotaz),
  };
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
    if (url.pathname === "/hledej" && pozadavek.method === "GET") {
      if (!(await prihlasen(pozadavek, env))) return odpoved({ chyba: "Přihlaste se" }, 401);
      const p = (klic, max) => (url.searchParams.get(klic) ?? "").replace(/\s+/g, " ").trim().slice(0, max);
      const [nazev, autor, rok, id] = [p("nazev", 150), p("autor", 100), p("rok", 4), p("vydani", 20)];
      if (normalizuj(nazev).length < 2) return odpoved({ chyba: "Chybí název" }, 400);
      if ((rok && !/^(1[4-9]|20)\d\d$/.test(rok)) || (id && !/^[a-z0-9]{4,20}$/.test(id))) return odpoved({ chyba: "Neplatný rok nebo vydání" }, 400);
      try {
        return odpoved(await hledej({ nazev, autor, rok, id }, env));
      } catch {
        return odpoved({ chyba: "Trh knih teď neodpovídá" }, 502);
      }
    }
    return odpoved({ chyba: "Neznámá adresa" }, 404);
  },
};
