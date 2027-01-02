/**
 * Kniha4U Sken – logika telefonní aplikace.
 * Data drží IndexedDB (přežijí zavření prohlížeče), fotky jako WebP Bloby.
 * Export = ZIP { skeny.json, fotky/<n>.webp }, který načte aplikace Kniha4U na PC.
 */

import { strToU8, zipSync } from "fflate";
import wasmUrl from "zxing-wasm/reader/zxing_reader.wasm?url";

type Sken = {
  id: string;
  typ: "kod" | "nazev";
  ean: string;
  nazev: string;
  autor: string;
  rok: string;
  box: string;
  cena: string;
  kusu: number;
  poznamka: string;
  foto: Blob | null;
  kdy: string;
  vydani?: Vydani | null; // vybrané v telefonu (Databáze knih / Trh knih / AbeBooks)
  trhKnih?: TrhVydani | null; // kniha bez ISBN: která to na Trhu knih je (null = navržená odmítnutá)
  cizi?: boolean; // cizojazyčná kniha (vlajka EU) – vydání z AbeBooks, PC hledá tamtéž
};

/** Jedno vydání od prostředníka (složka `prostrednik/`). AbeBooks navíc isbn, vazba a počet nabídek. */
type Vydani = {
  zdroj: "databazeknih" | "trhknih" | "abebooks";
  odkaz: string; nazev: string; autor: string; rok: string; nakladatel: string; obalka: string;
  jazyk?: string; isbn?: string; vazba?: string; nabidek?: number; podleKodu?: boolean;
};

/** Vydání na Trhu knih od Workeru `prostrednik-sken` (/hledej). `cena` = nejnižší nabídka, 0 = nikdo nenabízí. */
type TrhVydani = { id: string; odkaz: string; nazev?: string; podtitul?: string; autor?: string; rok?: string; nakladatel?: string; obalka?: string; cena?: number };

const TEXTOVA_POLE = ["ean", "nazev", "autor", "rok", "box", "cena", "poznamka"] as const;

const $ = <T extends HTMLElement>(vyber: string) => document.querySelector<T>(vyber)!;
const formular = $<HTMLDialogElement>("#formular");
const kamera = $("#kamera");
const pole = (nazev: string) => $<HTMLFormElement>("#formular-obsah").elements.namedItem(nazev) as HTMLInputElement;
const bezDiakritiky = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const cislice = (s: string) => s.replace(/[^0-9Xx]/g, "").toUpperCase();
const knih = (n: number) => `${n} ${n === 1 ? "kniha" : n >= 2 && n <= 4 ? "knihy" : "knih"}`;

/* ---------- přihlášení (Cloudflare Worker, složka `prostrednik-sken/`) ----------
   Jméno a heslo zná jen Worker; telefon si drží podepsaný token (90 dní), takže aplikace jde otevřít i bez signálu.
   Prázdné „skenApi“ ve web.config.json = bez přihlášení a bez cen z Trhu knih. */

const API = document.body.dataset.api ?? "";
const prihlaseni = $<HTMLDialogElement>("#prihlaseni");
const token = () => localStorage.getItem("token") ?? "";
const jePrihlasen = () => !API || Number(token().split(".")[0]) > Date.now();

function ukazPrihlaseni() {
  const ok = jePrihlasen();
  document.body.classList.toggle("zamceno", !ok);
  $("#odhlasit").hidden = !API || !ok;
  if (ok) return prihlaseni.open && prihlaseni.close();
  if (!prihlaseni.open) prihlaseni.showModal();
}
prihlaseni.addEventListener("cancel", (e) => e.preventDefault());
prihlaseni.addEventListener("close", ukazPrihlaseni); // zavřít jde jen přihlášením
function odhlas() {
  localStorage.removeItem("token");
  ukazPrihlaseni();
}
$("#odhlasit").addEventListener("click", () => confirm("Odhlásit se? Knihy uložené v telefonu zůstanou.") && odhlas());

$<HTMLFormElement>("#prihlaseni-obsah").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target as HTMLFormElement;
  const chyba = $("#prihlaseni-chyba");
  const tl = f.querySelector<HTMLButtonElement>("button")!;
  tl.disabled = true;
  chyba.hidden = true;
  try {
    const o = await fetch(`${API}/prihlaseni`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.fromEntries(new FormData(f))),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await o.json();
    if (o.ok) {
      localStorage.setItem("token", data.token);
      f.reset();
      ukazPrihlaseni();
      if (formular.open) nactiPodleIsbn(), hledejNaTrhu(); // přihlášení vypršelo u rozepsané knihy
    } else chyba.textContent = data.chyba;
    chyba.hidden = o.ok;
  } catch {
    chyba.textContent = "Přihlášení se nepovedlo – zkontrolujte připojení a zkuste znovu.";
    chyba.hidden = false;
  } finally {
    tl.disabled = false;
  }
});
ukazPrihlaseni();

/* ---------- úložiště (IndexedDB) ---------- */

const db = new Promise<IDBDatabase>((hotovo, chyba) => {
  const pozadavek = indexedDB.open("kniha4u-sken", 1);
  pozadavek.onupgradeneeded = () => pozadavek.result.createObjectStore("skeny", { keyPath: "id" });
  pozadavek.onsuccess = () => hotovo(pozadavek.result);
  pozadavek.onerror = () => chyba(pozadavek.error);
});

async function uloziste<T>(rezim: IDBTransactionMode, akce: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const s = (await db).transaction("skeny", rezim).objectStore("skeny");
  return new Promise((hotovo, chyba) => {
    const p = akce(s);
    p.onsuccess = () => hotovo(p.result as T);
    p.onerror = () => chyba(p.error);
  });
}
/* Fotka se ukládá jako holá data: Safari umí Blob z databáze po přepsání záznamu ztratit. Starší záznamy mají ještě Blob. */
type UlozenaFoto = Blob | { data: ArrayBuffer; typ: string } | null;
const zUlozene = (foto: UlozenaFoto) => (foto && "data" in foto ? new Blob([foto.data], { type: foto.typ }) : foto);
// Starší záznamy (před přidáním kusů) dostanou 1 kus.
const vsechny = async () =>
  (await uloziste<(Omit<Sken, "foto"> & { foto: UlozenaFoto })[]>("readonly", (s) => s.getAll())).map((s): Sken => ({ ...s, foto: zUlozene(s.foto), kusu: s.kusu || 1 })).sort((a, b) => b.kdy.localeCompare(a.kdy));
async function uloz(sken: Sken) {
  const foto: UlozenaFoto = sken.foto && { data: await sken.foto.arrayBuffer(), typ: sken.foto.type };
  await uloziste("readwrite", (s) => s.put({ ...sken, foto }));
}
const smaz = (id: string) => uloziste("readwrite", (s) => s.delete(id));

/* ---------- veřejný katalog (upozornění „tuhle už máte“) ---------- */

/** ISBN-10 i ISBN-13 téže knihy → stejný klíč (devět číslic uprostřed): v nabídce bývá „8086128628“, kamera čte „9788086128627“. */
function klicKodu(text: string) {
  const kod = cislice(text);
  return /^978\d{10}$/.test(kod) ? kod.slice(3, 12) : /^\d{9}[\dX]$/.test(kod) ? kod.slice(0, 9) : kod;
}

let katalog: { id: number; nazev: string; autor: string; text: string; kod: string; boxy: string[] }[] = [];
fetch(document.body.dataset.rejstrik!)
  .then((r) => r.json())
  .then((data: (string | number)[][]) => {
    // Formát hledani.json: [id, slug, název, autor, cena, rok, nakladatel, isbn, fotka, box]
    katalog = data.map((z) => ({ id: Number(z[0]), nazev: String(z[2]), autor: String(z[3]), text: bezDiakritiky(String(z[2])), kod: klicKodu(String(z[7])), boxy: String(z[9] ?? "").split(",").map((b) => b.trim()) }));
    vykresli(); // doplní názvy známých knih a štítky „už máte“
  })
  .catch(() => {});

function uzMate(s: Pick<Sken, "typ" | "ean" | "nazev">): string | null {
  if (s.typ === "kod") {
    return cislice(s.ean).length >= 10 ? katalog.find((k) => k.kod === klicKodu(s.ean))?.nazev ?? null : null;
  }
  const hledany = bezDiakritiky(s.nazev);
  return hledany ? katalog.find((k) => k.text === hledany)?.nazev ?? null : null;
}

/**
 * Doplní na pozadí údaje už uložené knihy. Čtení i zápis jsou v jedné transakci, aby si dvě doplnění nepřepsala výsledek.
 * Smazanou nebo právě otevřenou knihu nechá být.
 */
async function doplnUlozenou(id: string, zmena: (s: Sken) => Partial<Sken>) {
  if (upravovany?.id === id && formular.open) return;
  const d = await db;
  await new Promise<void>((hotovo, chyba) => {
    const t = d.transaction("skeny", "readwrite");
    const sklad = t.objectStore("skeny");
    const cteni = sklad.get(id);
    cteni.onsuccess = () => cteni.result && sklad.put({ ...cteni.result, ...zmena(cteni.result) });
    t.oncomplete = () => hotovo();
    t.onerror = t.onabort = () => chyba(t.error);
  });
  await vykresli();
}

/* ---------- drobnosti ---------- */

function toast(text: string, akce?: { text: string; fn: () => void }) {
  const el = $("#toast");
  el.replaceChildren(text);
  if (akce) el.append(Object.assign(document.createElement("button"), { textContent: akce.text, onclick: () => ((el.hidden = true), akce.fn()) }));
  el.hidden = false;
  clearTimeout(Number(el.dataset.casovac));
  el.dataset.casovac = String(setTimeout(() => (el.hidden = true), akce ? 5000 : 2200));
}

let zvuk: AudioContext | null = null;
function pipni() {
  navigator.vibrate?.(60);
  try {
    zvuk ??= new AudioContext();
    const o = zvuk.createOscillator();
    const g = zvuk.createGain();
    o.frequency.value = 1320;
    g.gain.setValueAtTime(0.15, zvuk.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, zvuk.currentTime + 0.12);
    o.connect(g).connect(zvuk.destination);
    o.start();
    o.stop(zvuk.currentTime + 0.12);
  } catch {
    // bez zvuku – vibrace stačí
  }
}

const posledniBoxy = (): string[] => JSON.parse(localStorage.getItem("boxy") ?? "[]");
function zapamatujBox(box: string) {
  if (box) localStorage.setItem("boxy", JSON.stringify([box, ...posledniBoxy().filter((b) => b !== box)].slice(0, 6)));
}

/* ---------- rozpracovaný box („Pokračujte v BOX192“) ----------
   Drží se, dokud uživatel nedá „Další“ nebo neuloží první knihu do následujícího boxu. Jedna kniha uložená jinam ho nezmění.
   Poprvé se vezme z naposledy přidané knihy v katalogu. */
const boxNyni = () => localStorage.getItem("box-nyni") ?? "";
/** BOX192 → BOX193, A09 → A10; box bez čísla na konci další nemá. */
const dalsiBox = (box: string) => (/\d+$/.test(box) ? box.replace(/\d+$/, (c) => String(Number(c) + 1).padStart(c.length, "0")) : "");
function nastavBox(box: string) {
  localStorage.setItem("box-nyni", box);
  zapamatujBox(box);
}

function ukazBox(skeny: Sken[]) {
  const posledni = katalog.reduce<(typeof katalog)[number] | null>((p, k) => (k.boxy[0] && k.id > (p?.id ?? 0) ? k : p), null);
  if (!boxNyni() && posledni) nastavBox(posledni.boxy[0]);
  const box = boxNyni();
  $("#pokracovat").hidden = !box;
  if (!box) return;
  const vTelefonu = skeny.filter((s) => s.box === box); // nejnovější první
  const vNabidce = katalog.filter((k) => k.boxy.includes(box)).sort((a, b) => b.id - a.id);
  const kniha = vTelefonu[0] ? uzMate(vTelefonu[0]) ?? (vTelefonu[0].nazev || `EAN ${vTelefonu[0].ean}`) : vNabidce[0]?.nazev;
  $("#box-nyni").textContent = box;
  $("#box-stav").textContent =
    [vNabidce.length ? `${knih(vNabidce.length)} na webu` : "", vTelefonu.length ? `${knih(vTelefonu.length)} v telefonu` : ""].filter(Boolean).join(" · ") || "Zatím prázdný";
  $("#box-posledni").textContent = kniha ? `Naposledy: ${kniha}` : "";
  $("#box-dalsi").hidden = !dalsiBox(box);
  $("#box-dalsi-nazev").textContent = dalsiBox(box);
}

$("#box-dalsi").addEventListener("click", async () => {
  const puvodni = boxNyni();
  nastavBox(dalsiBox(puvodni));
  navigator.vibrate?.(25);
  await vykresli();
  toast(`Pokračujete v ${boxNyni()}`, { text: "Vrátit", fn: () => (nastavBox(puvodni), vykresli()) });
});
$("#box-zmenit").addEventListener("click", () => {
  const box = prompt("Ve kterém boxu pokračujete?", boxNyni())?.trim().toUpperCase();
  if (box) nastavBox(box), vykresli();
});

/* Režim podle vlajky EU: vypnutá = české knihy (Databáze knih, Trh knih), zapnutá = cizojazyčné
   (AbeBooks + odkazy Goodreads a Booklooker). Platí pro nově přidané knihy; každá si režim nese s sebou. */
const jeCizi = () => localStorage.getItem("cizi") === "1";
function ukazRezim() {
  $("#cizi").setAttribute("aria-pressed", String(jeCizi()));
  $("#rezim-cizi").hidden = !jeCizi();
}
$("#cizi").addEventListener("click", () => {
  localStorage.setItem("cizi", jeCizi() ? "0" : "1");
  ukazRezim();
  navigator.vibrate?.(15);
  toast(jeCizi() ? "Cizojazyčné – AbeBooks, Goodreads, Booklooker" : "České knihy – Databáze knih a Trh knih");
});

/** Plátno → WebP (kde ho prohlížeč neumí, JPEG). */
async function naObrazek(platno: HTMLCanvasElement): Promise<Blob> {
  const naBlob = (typ: string, kvalita: number) => new Promise<Blob | null>((r) => platno.toBlob(r, typ, kvalita));
  const webp = await naBlob("image/webp", 0.82);
  const obrazek = webp?.type === "image/webp" ? webp : await naBlob("image/jpeg", 0.85);
  uvolni(platno);
  if (!obrazek) throw new Error("obrázek se nepodařilo vytvořit");
  return obrazek;
}

/** Obrázek na plátno: delší strana nejvýš `max`, malé obrázky se zvětší aspoň na `min`. */
async function naPlatno(soubor: Blob, max: number, min = 0) {
  const obraz = await nactiObraz(soubor);
  const [sirka, vyska] = obraz instanceof HTMLImageElement ? [obraz.naturalWidth, obraz.naturalHeight] : [obraz.width, obraz.height];
  const delsi = Math.max(sirka, vyska);
  const pomer = Math.min(max / delsi, Math.max(1, min / delsi));
  const platno = Object.assign(document.createElement("canvas"), { width: Math.round(sirka * pomer), height: Math.round(vyska * pomer) });
  platno.getContext("2d")!.drawImage(obraz, 0, 0, platno.width, platno.height);
  if (obraz instanceof HTMLImageElement) URL.revokeObjectURL(obraz.src);
  else obraz.close(); // velká fotka drží stovky MB – iPhone by po pár knihách další nenačetl
  return platno;
}

/** Když fotku nezvládne createImageBitmap (málo paměti, formát HEIC), zkusí ji prohlížeč načíst jako běžný obrázek. */
async function nactiObraz(soubor: Blob): Promise<ImageBitmap | HTMLImageElement> {
  try {
    return await createImageBitmap(soubor, { imageOrientation: "from-image" });
  } catch {
    const obr = new Image();
    obr.src = URL.createObjectURL(soubor);
    try {
      await obr.decode();
    } catch (chyba) {
      URL.revokeObjectURL(obr.src);
      throw chyba;
    }
    return obr;
  }
}

/** Uvolní paměť plátna hned (Safari ji jinak drží a má na ni strop). */
const uvolni = (platno: HTMLCanvasElement | null) => platno && (platno.width = platno.height = 0);

/* ---------- tlačítko Zpět (Android) / gesto zpět (iPhone) zavře okno nebo kameru ---------- */

// Úrovně v historii: 1 = formulář nebo kamera, 2 = ořez obálky / výběr vydání nad formulářem, 3 = náhled vydání.
const orez = $<HTMLDialogElement>("#orez");
const vydaniOkno = $<HTMLDialogElement>("#vydani");
const otevrenaVrstva = () => formular.open || !kamera.hidden;
// Krok zpět, který dělá aplikace sama (po zavření vrstvy). Safari ho dokončí až za chvíli – mezitím se
// už může otevřít další vrstva (sken → formulář) a ta se nesmí zavřít, jako by uživatel dal Zpět.
let vlastniZpet = false;
function vlastniKrokZpet(kroku = 1) {
  vlastniZpet = true;
  history.go(-kroku);
}
function vrstvaOtevrena() {
  if (!history.state?.k4u) history.pushState({ k4u: 1 }, "");
}
function vrstvaZavrena() {
  // Když se hned otevře další vrstva (sken → formulář), záznam v historii zůstane.
  setTimeout(() => !otevrenaVrstva() && !vlastniZpet && history.state?.k4u && vlastniKrokZpet(), 60);
}
addEventListener("popstate", (e) => {
  if (vlastniZpet) {
    vlastniZpet = false;
    if (otevrenaVrstva()) vrstvaOtevrena(); // mezitím otevřená vrstva dostane svůj záznam zpět
    return;
  }
  const uroven = e.state?.k4u ?? 0;
  if (uroven < 3 && !$("#vydani-nahled").hidden) zavriNahledVydani();
  if (uroven < 2 && vydaniOkno.open) vydaniOkno.close();
  if (uroven < 2 && orez.open) orez.close();
  if (uroven >= 1) return;
  if (formular.open) zavritFormular();
  if (!kamera.hidden) zastavKameru();
});

/* ---------- seznam ---------- */

const urlFotek = new Map<string, string>();

async function vykresli() {
  const skeny = await vsechny();
  ukazBox(skeny);
  const kusu = skeny.reduce((s, k) => s + k.kusu, 0);
  const cena = skeny.reduce((s, k) => s + (Number(k.cena) || 0) * k.kusu, 0);
  $("#pocet").textContent = skeny.length ? `${knih(skeny.length)}${kusu > skeny.length ? ` · ${kusu} ks` : ""}${cena ? ` · ${cena.toLocaleString("cs-CZ")} Kč` : ""}` : "Zatím nic";
  $<HTMLButtonElement>("#odeslat").disabled = !skeny.length;
  $("#prazdno").hidden = skeny.length > 0;

  $("#seznam").replaceChildren(...skeny.map((s) => {
    const tl = Object.assign(document.createElement("button"), { className: "polozka", onclick: () => otevriFormular(s) });
    const nahled = Object.assign(document.createElement("span"), { className: "nahled" });
    const pismeno = () => Object.assign(document.createElement("b"), { textContent: (s.nazev || "?").charAt(0).toUpperCase() });
    const obalka = s.vydani?.obalka || s.trhKnih?.obalka;
    if (s.foto) {
      if (!urlFotek.has(s.id)) urlFotek.set(s.id, URL.createObjectURL(s.foto));
      nahled.append(Object.assign(document.createElement("img"), { src: urlFotek.get(s.id), alt: "" }));
    } else if (obalka) {
      // Bez vlastní fotky obálka vybraného vydání z portálu (bez internetu písmeno).
      const obr = Object.assign(document.createElement("img"), { src: obalka, alt: "", referrerPolicy: "no-referrer" });
      obr.onerror = () => obr.replaceWith(pismeno());
      nahled.append(obr);
    } else if (s.typ === "kod") {
      nahled.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 6v12M8 6v12M11 6v12M15 6v12M18 6v12M20 6v12"/></svg>';
    } else nahled.append(pismeno());

    const text = Object.assign(document.createElement("span"), { className: "polozka-text" });
    // Naskenovaná kniha, která už je v nabídce, se ukáže pod svým názvem; ostatní doplní PC podle EAN.
    const znama = uzMate(s);
    const nazev = s.typ === "kod" ? znama ?? (s.nazev || `EAN ${s.ean}`) : s.nazev;
    const detail = s.vydani ? [s.vydani.autor, s.vydani.rok, s.vydani.nakladatel].filter(Boolean).join(" · ")
      : s.typ === "kod" ? (znama ? `EAN ${s.ean}` : "údaje doplní PC") : [s.autor, s.rok].filter(Boolean).join(" · ") || "bez autora a roku";
    const stitky = Object.assign(document.createElement("span"), { className: "stitky" });
    for (const [t, pozor] of [[s.box || "bez boxu", !s.box], [s.kusu > 1 ? `${s.kusu} ks` : "", false], [s.cena ? `${s.cena} Kč` : "", false], [s.cizi ? "cizojazyčná" : "", false], [znama ? "už máte" : "", true]] as const) {
      if (t) stitky.append(Object.assign(document.createElement("span"), { className: `stitek${pozor ? " stitek-pozor" : ""}`, textContent: t }));
    }
    text.append(Object.assign(document.createElement("strong"), { textContent: nazev }), Object.assign(document.createElement("small"), { textContent: detail }), stitky);
    tl.append(nahled, text);
    return prejeti(tl, s);
  }));
}

async function smazKnihu(s: Sken) {
  await smaz(s.id);
  await vykresli();
  toast("Smazáno", { text: "Vrátit", fn: async () => (await uloz(s), vykresli()) });
}

const IKONA_KOS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" /></svg>';
const IKONA_TUZKA = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>';
const PREJETI = 90; // o kolik px se musí karta posunout, aby se po puštění něco stalo

/** Přejetí po knize v seznamu: doprava smaže (jde vrátit), doleva otevře úpravu. Svisle se dál posouvá seznam. */
function prejeti(karta: HTMLElement, s: Sken) {
  const obal = Object.assign(document.createElement("div"), { className: "prejeti", innerHTML: `<span class="prejeti-smazat">${IKONA_KOS}Smazat</span><span class="prejeti-upravit">Upravit${IKONA_TUZKA}</span>` });
  obal.append(karta);
  let start: { x: number; y: number } | null = null;
  let posun = 0;
  let tazeni = false;
  const posunKartu = (x: number) => {
    posun = x;
    karta.style.transform = x ? `translateX(${x}px)` : "";
    obal.dataset.smer = x > 0 ? "smazat" : x < 0 ? "upravit" : "";
    obal.classList.toggle("dost", Math.abs(x) >= PREJETI);
  };
  karta.addEventListener("pointerdown", (e) => {
    if (!e.isPrimary || e.button) return;
    start = { x: e.clientX, y: e.clientY };
    tazeni = false;
  });
  karta.addEventListener("pointermove", (e) => {
    if (!start) return;
    const x = e.clientX - start.x;
    if (!tazeni) {
      if (Math.abs(x) < 10 || Math.abs(x) < Math.abs(e.clientY - start.y)) return;
      tazeni = true;
      karta.setPointerCapture(e.pointerId);
      karta.classList.add("tazena");
    }
    posunKartu(x);
  });
  const konec = (zruseno: boolean) => {
    start = null;
    if (!tazeni) return;
    karta.classList.remove("tazena");
    const akce = zruseno || Math.abs(posun) < PREJETI ? "" : posun > 0 ? "smazat" : "upravit";
    if (akce === "smazat") {
      navigator.vibrate?.(25);
      karta.style.transform = "translateX(110%)";
      return void setTimeout(() => smazKnihu(s), 180);
    }
    posunKartu(0);
    if (akce) otevriFormular(s);
  };
  karta.addEventListener("pointerup", () => konec(false));
  karta.addEventListener("pointercancel", () => konec(true));
  // Klepnutí, které přijde po přejetí, už úpravu neotevírá.
  obal.addEventListener("click", (e) => tazeni && (e.stopPropagation(), (tazeni = false)), true);
  return obal;
}

/* ---------- formulář (spodní list) ---------- */

let upravovany: Sken | null = null;
let novaFoto: Blob | null | undefined;
let jeNova = false; // právě přidávaná kniha (ne úprava uložené)

function otevriFormular(sken: Partial<Sken> & Pick<Sken, "typ">, zprava?: string, foti = false) {
  upravovany = { id: crypto.randomUUID(), ean: "", nazev: "", autor: "", rok: "", box: boxNyni() || (posledniBoxy()[0] ?? ""), cena: "", kusu: 1, poznamka: "", foto: null, kdy: new Date().toISOString(), cizi: jeCizi(), ...sken };
  novaFoto = undefined;
  zdrojObalky = null;
  const novy = !sken.id;
  jeNova = novy;
  $("#formular-nadpis").textContent = novy ? (sken.typ === "kod" ? "Naskenovaná kniha" : "Kniha bez kódu") : "Upravit";
  $("#pole-kod").hidden = sken.typ !== "kod";
  $("#pole-nazev").hidden = sken.typ !== "nazev";
  pole("nazev").required = sken.typ === "nazev";
  $("#formular-smazat").hidden = novy;
  $("#formular-dalsi").textContent = sken.typ === "kod" ? "Uložit + skenovat" : "Uložit + další";
  for (const k of TEXTOVA_POLE) pole(k).value = upravovany[k];
  pole("kusu").value = String(upravovany.kusu);
  $("#ocr-radky").hidden = true;
  $("#ocr-stav").textContent = "Vyfoťte obálku nebo titulní stranu";
  $<HTMLButtonElement>("#ocr-tl").disabled = false;
  ukazFoto(upravovany.foto);
  primo = { dotaz: "", vydani: [], zalozka: "databazeknih", stav: "" };
  cenaRucne = !!upravovany.cena;
  ukazVydani(upravovany.vydani ?? null);
  aktualizujUpozorneni(zprava);

  $("#posledni-boxy").replaceChildren(...posledniBoxy().map((b) =>
    Object.assign(document.createElement("button"), { type: "button", textContent: b, onclick: () => ((pole("box").value = b), oznacBox(), navigator.vibrate?.(15)) })));
  oznacBox();
  formular.returnValue = "";
  formular.classList.remove("odjezd", "navrat");
  formular.style.transform = "";
  formular.showModal();
  $("#list-telo").scrollTop = 0;
  vrstvaOtevrena();
  nactiPodleIsbn();
  hledejNaTrhu();
  hledejPrimo();
  if (sken.typ === "nazev" && novy && !foti) pole("nazev").focus(); // při focení by klávesnice jen překážela
}

/** Zvýrazní čip boxu, který je zrovna vyplněný. */
function oznacBox() {
  const box = pole("box").value.trim().toUpperCase();
  for (const c of $("#posledni-boxy").children) c.setAttribute("aria-pressed", String(c.textContent === box));
}
pole("box").addEventListener("input", oznacBox);

// Pole, do kterého se píše, se posune doprostřed – nezakryje ho klávesnice ani tlačítka dole.
$("#list-telo").addEventListener("focusin", (e) => {
  const prvek = e.target as HTMLElement;
  if (prvek.matches("input")) setTimeout(() => prvek.scrollIntoView({ block: "center", behavior: "smooth" }), 300);
});

/** Zavře bez uložení – s animací sjetí dolů. */
function zavritFormular() {
  if (!formular.open) return;
  formular.classList.add("odjezd");
  setTimeout(() => formular.close(""), 230);
}

let urlNahledu = "";
function ukazFoto(foto: Blob | null) {
  $("#foto-chyba").hidden = true;
  $("#foto-prazdne").hidden = $("#foto-galerie").hidden = !!foto;
  $("#foto-karta").hidden = !foto;
  URL.revokeObjectURL(urlNahledu);
  urlNahledu = foto ? URL.createObjectURL(foto) : "";
  if (foto) $<HTMLImageElement>("#foto-nahled").src = urlNahledu;
}

function aktualizujUpozorneni(zprava?: string) {
  const shoda = upravovany && uzMate({ typ: upravovany.typ, ean: pole("ean").value, nazev: pole("nazev").value });
  const text = zprava ?? (shoda ? `Tuhle už máte v nabídce: „${shoda}“. PC nabídne přidat kus.` : "");
  const el = $("#upozorneni");
  el.hidden = !text;
  el.textContent = text;
}
pole("nazev").addEventListener("input", () => aktualizujUpozorneni());
pole("ean").addEventListener("input", () => aktualizujUpozorneni());

const nastavKusy = (n: number) => (pole("kusu").value = String(Math.max(1, Math.min(99, n || 1))));
$("#kusu-minus").addEventListener("click", () => nastavKusy(Number(pole("kusu").value) - 1));
$("#kusu-plus").addEventListener("click", () => nastavKusy(Number(pole("kusu").value) + 1));
pole("kusu").addEventListener("change", () => nastavKusy(Number(pole("kusu").value)));

/* Obálka: vyfotit → oříznout na 2 : 3. Původní fotka zůstane v paměti, aby šel ořez kdykoli upravit. */
let zdrojObalky: ZdrojObalky | null = null;

async function upravObalku(zdroj: ZdrojObalky) {
  const chyba = $("#foto-chyba");
  const kniha = upravovany;
  chyba.textContent = "Načítám fotku…";
  chyba.hidden = false;
  let vysledek: Awaited<ReturnType<typeof oriznout>>;
  try {
    vysledek = await oriznout(zdroj);
  } catch (e) {
    // Hláška patří do formuláře – toast by za otevřeným oknem nebyl vidět.
    chyba.textContent = `Fotku se nepodařilo načíst. Zkuste ji vyfotit znovu, případně stránku obnovte. (${e instanceof Error ? e.message || e.name : e})`;
    return;
  }
  chyba.hidden = true;
  if (!vysledek || upravovany !== kniha) return;
  zdrojObalky = vysledek.zdroj;
  novaFoto = vysledek.foto;
  ukazFoto(novaFoto);
}

/** Vstup se maže před výběrem (ne po něm), ať jde vybrat stejná fotka znovu a soubor zůstane čitelný. */
function otevriVstup(vyber: string) {
  const vstup = $<HTMLInputElement>(vyber);
  vstup.value = "";
  vstup.click();
}
const vyfotitObalku = () => otevriVstup("#foto-vstup");
$("#foto-galerie").addEventListener("click", () => otevriVstup("#foto-galerie-vstup"));
$("#foto-prazdne").addEventListener("click", vyfotitObalku);
$("#foto-znovu").addEventListener("click", vyfotitObalku);
for (const vyber of ["#foto-vstup", "#foto-galerie-vstup"]) {
  $(vyber).addEventListener("change", (e) => {
    const soubor = (e.target as HTMLInputElement).files?.[0];
    if (soubor) upravObalku({ foto: soubor, otoceni: 0, vyrez: null });
  });
}

const upravitOrez = () => {
  const foto = novaFoto === undefined ? upravovany?.foto : novaFoto;
  if (foto) upravObalku(zdrojObalky ?? { foto, otoceni: 0, vyrez: null });
};
$("#foto-obalka").addEventListener("click", upravitOrez);
$("#foto-oriznout").addEventListener("click", upravitOrez);
$("#foto-odebrat").addEventListener("click", () => {
  novaFoto = null;
  zdrojObalky = null;
  ukazFoto(null);
});

// Zavření: ×, klepnutí na ztmavené pozadí, Esc (nativně) – vše bez uložení.
$("#formular-zavrit").addEventListener("click", zavritFormular);
formular.addEventListener("click", (e) => e.target === formular && zavritFormular());

// Stažení listu prstem dolů za horní část (úchyt + nadpis).
(() => {
  const hlava = $("#list-hlava");
  let start = 0;
  let posun = 0;
  let cas = 0;
  hlava.addEventListener("pointerdown", (e) => {
    if ((e.target as HTMLElement).closest("button")) return;
    start = e.clientY;
    posun = 0;
    cas = performance.now();
    hlava.setPointerCapture(e.pointerId);
    formular.classList.remove("navrat");
    formular.classList.add("tazeni");
  });
  hlava.addEventListener("pointermove", (e) => {
    if (!formular.classList.contains("tazeni")) return;
    posun = Math.max(0, e.clientY - start);
    formular.style.transform = `translateY(${posun}px)`;
  });
  const konec = () => {
    if (!formular.classList.contains("tazeni")) return;
    formular.classList.remove("tazeni");
    const rychlost = posun / Math.max(1, performance.now() - cas);
    if (posun > 110 || (posun > 40 && rychlost > 0.6)) return zavritFormular();
    formular.classList.add("navrat");
    formular.style.transform = "";
  };
  hlava.addEventListener("pointerup", konec);
  hlava.addEventListener("pointercancel", konec);
})();

formular.addEventListener("close", async () => {
  const akce = formular.returnValue;
  formular.returnValue = "";
  formular.classList.remove("odjezd", "tazeni");
  formular.style.transform = "";
  vrstvaZavrena();
  if (!upravovany || !akce) return;

  if (akce === "smazat") {
    return smazKnihu({ ...upravovany });
  }
  const sken: Sken = { ...upravovany, foto: novaFoto === undefined ? upravovany.foto : novaFoto };
  for (const k of TEXTOVA_POLE) sken[k] = pole(k).value.trim();
  sken.box = sken.box.toUpperCase();
  sken.cena = sken.cena.replace(/\D/g, "");
  sken.kusu = Math.max(1, Number(pole("kusu").value) || 1);
  if (sken.typ === "kod" && !cislice(sken.ean)) return toast("Chybí kód");
  if (sken.typ === "nazev" && !sken.nazev) return toast("Chybí název");
  urlFotek.delete(sken.id);
  await uloz(sken);
  dohledejUlozenou(sken, !sken.cena && !cenaRucne);
  zapamatujBox(sken.box);
  navigator.vibrate?.(25);
  const jinam = jeNova && !!sken.box && sken.box !== boxNyni();
  if (jinam && (!boxNyni() || sken.box === dalsiBox(boxNyni()))) {
    nastavBox(sken.box);
    toast(`Uloženo – pokračujete v ${sken.box}`);
  } else if (jinam) toast(`Uloženo do ${sken.box}`, { text: "Pokračovat v něm", fn: () => (nastavBox(sken.box), vykresli()) });
  else toast("Uloženo");
  await vykresli();
  if (akce === "dalsi") sken.typ === "kod" ? spustKameru() : otevriFormular({ typ: "nazev" }, undefined, fotiDalsi);
  fotiDalsi = false;
});

/* „Uložit + další“ u knihy bez kódu rovnou otevře foťák na název další knihy. iPhone ho dovolí otevřít jen přímo
   při klepnutí, proto už tady – než se fotka udělá, je kniha uložená a formulář další knihy otevřený. */
let fotiDalsi = false;
$("#formular-dalsi").addEventListener("click", () => {
  fotiDalsi = upravovany?.typ === "nazev" && !!pole("nazev").value.trim() && $<HTMLFormElement>("#formular-obsah").checkValidity();
  if (fotiDalsi) vyfotNazev();
});

/* ---------- vydání z Databáze knih / Trhu knih / AbeBooks (přes prostředníka) ----------
   Telefon nesmí číst cizí weby – seznam vydání vrací prostředník (Cloudflare Worker, složka `prostrednik/`).
   Stránka vydání se ukáže v rámečku přímo z portálu; „Tohle je ono“ přenese název, autora a rok do formuláře.
   Cizojazyčné knihy: AbeBooks (do rámečku nejde – místo stránky vlastní karta s údaji a odkazem);
   Goodreads a Booklooker automatické dotazy blokují, proto jen odkazy do prohlížeče. */

const PROSTREDNIK = document.body.dataset.prostrednik ?? "";
const NAZVY_ZDROJU = { databazeknih: "Databáze knih", trhknih: "Trh knih", abebooks: "AbeBooks" } as const;
const ODKAZ_PORTALU = /^https:\/\/www\.(databazeknih\.cz|trhknih\.cz|abebooks\.com)\//;
const JAZYKY: Record<string, string> = {
  cze: "čeština", slo: "slovenština", ger: "němčina", eng: "angličtina", fre: "francouzština", spa: "španělština", ita: "italština",
  pol: "polština", rus: "ruština", ukr: "ukrajinština", hun: "maďarština", dut: "nizozemština", por: "portugalština", lat: "latina",
  swe: "švédština", dan: "dánština",
};
const jazyk = (v: Vydani) => (v.jazyk ? JAZYKY[v.jazyk] ?? v.jazyk : "");
const udajeVydani = (v: Vydani) => [v.autor, v.rok, v.nakladatel, jazyk(v)].filter(Boolean).join(" · ");
const vstupVydani = () => $<HTMLFormElement>("#vydani-hledat").elements.namedItem("q") as HTMLInputElement;
let nahledVydani: Vydani | null = null;
let cisloHledani = 0; // starší hledání, které doběhne později, už nic nevykreslí
let vysledkyVydani: Vydani[] = [];
let zalozka: Vydani["zdroj"] = "databazeknih";
let dotazVydani = "";

/* Goodreads a Booklooker (otevírají se v prohlížeči): podle ISBN rovnou kniha, jinak hledání textu. */
const jeIsbn = (dotaz: string) => !/\p{L}/u.test(dotaz.replace(/x$/i, "")) && cislice(dotaz).length >= 10;
const goodreads = (dotaz: string) =>
  jeIsbn(dotaz) ? `https://www.goodreads.com/book/isbn/${cislice(dotaz)}` : `https://www.goodreads.com/search?q=${encodeURIComponent(dotaz)}`;
const booklooker = (dotaz: string) =>
  jeIsbn(dotaz)
    ? `https://www.booklooker.de/B%C3%BCcher/Angebote/isbn=${cislice(dotaz)}`
    : `https://www.booklooker.de/B%C3%BCcher/Angebote/infotext=${encodeURIComponent(dotaz).replace(/%20/g, "+")}`;
/** Ikona „otevře se mimo aplikaci“ za text odkazu. */
const IKONA_VEN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9" /><path d="M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5" /></svg>';
function odkazVen(text: string, href: string, trida = "") {
  const a = Object.assign(document.createElement("a"), { href, target: "_blank", rel: "noopener noreferrer", textContent: text, className: trida });
  a.insertAdjacentHTML("beforeend", IKONA_VEN);
  return a;
}

/** Ve formuláři: karta vybraného vydání, nebo tlačítko „Najít vydání“. */
function ukazVydani(v: Vydani | null) {
  $("#vydani-blok").hidden = !PROSTREDNIK;
  $("#vydani-najit-popis").textContent = upravovany?.cizi ? "Cizojazyčná – AbeBooks, Goodreads, Booklooker" : "Databáze knih a Trh knih – ověřte rok a nakladatele";
  $("#vydani-najit").hidden = !!v;
  $("#vydani-najit").classList.remove("hleda");
  $("#vydani-karta").hidden = !v;
  vykresliPrimo();
  if (!v) return;
  const obalka = $<HTMLImageElement>("#vydani-karta-obalka");
  obalka.hidden = !v.obalka;
  if (v.obalka) obalka.src = v.obalka;
  else obalka.removeAttribute("src");
  $("#vydani-karta-nazev").textContent = v.nazev;
  $("#vydani-karta-udaje").textContent = [udajeVydani(v), NAZVY_ZDROJU[v.zdroj]].filter(Boolean).join(" · ");
}

/** Kniha s kódem se hledá podle EAN, ostatní podle názvu a příjmení autora. */
function dotazKnihy() {
  const kod = cislice(pole("ean").value);
  const prijmeni = pole("autor").value.trim().split(/\s+/).at(-1) ?? "";
  return upravovany?.typ === "kod" && kod.length >= 8 ? kod : `${pole("nazev").value.trim()} ${prijmeni}`.trim();
}

/** Otevře výběr přes celou obrazovku; vydání už nalezená ve formuláři se znovu nestahují. */
function otevriVydani() {
  if (!upravovany) return;
  const dotaz = dotazKnihy();
  vstupVydani().value = dotaz;
  zavriNahledVydani();
  vysledkyVydani = [];
  $("#vydani-vysledky").replaceChildren();
  $("#vydani-zalozky").hidden = true;
  $("#vydani-stav").textContent = "";
  vydaniOkno.showModal();
  history.pushState({ k4u: 2 }, "");
  if (dotaz === primo.dotaz && primo.vydani.length) {
    cisloHledani++;
    dotazVydani = dotaz;
    zalozka = primo.zalozka;
    ukazVysledky(seradVydani(primo.vydani));
  } else if (dotaz.length >= 2) hledejVydani(dotaz);
  else vstupVydani().focus();
}

/**
 * Nejvíc shod s knihou nahoru: přesně podle EAN, název (jiný název dolů), rok (i ±1), příjmení autora, pak úplnost údajů.
 * U knihy s kódem bez názvu slouží jako vzor vydání nalezené podle EAN. Při rovnosti zůstane pořadí z portálu.
 */
function seradVydani(vydani: Vydani[]) {
  const vzor = vydani.find((v) => v.podleKodu);
  const nazev = bezDiakritiky(pole("nazev").value || vzor?.nazev || "");
  const prijmeni = bezDiakritiky(pole("autor").value || vzor?.autor || "").split(" ").at(-1) ?? "";
  const rok = Number(pole("rok").value) || 0;
  const skore = (v: Vydani) => {
    const n = bezDiakritiky(v.nazev);
    const r = Number(v.rok) || 0;
    // Název váží víc než rok: jiná kniha téhož autora ze stejného roku nesmí předběhnout tu hledanou.
    const nazevSedi = nazev && n === nazev ? 12 : nazev && n && (n.startsWith(nazev) || nazev.startsWith(n)) ? 6 : nazev && n && (n.includes(nazev) || nazev.includes(n)) ? 2 : nazev ? -10 : 0;
    return (v.podleKodu ? 20 : 0)
      + (rok && r === rok ? 8 : rok && r && Math.abs(r - rok) <= 1 ? 3 : 0)
      + nazevSedi
      + (prijmeni.length > 1 && bezDiakritiky(v.autor).split(" ").includes(prijmeni) ? 4 : 0)
      + (v.rok ? 1 : 0) + (v.nakladatel ? 1 : 0) + (v.obalka ? 1 : 0);
  };
  return vydani.map((v, i) => ({ v, s: skore(v), i })).sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.v);
}

/** Přepínač zdrojů: české, nebo AbeBooks + Goodreads a Booklooker (odkazy ven). Bez `vydani` (ještě se hledá) nemá počty. */
function zalozkyZdroju(vydani: Vydani[] | null, vybrana: Vydani["zdroj"], dotaz: string, prepni: (z: Vydani["zdroj"]) => void) {
  const zdroje: Vydani["zdroj"][] = upravovany?.cizi ? ["abebooks"] : ["databazeknih", "trhknih"];
  const tlacitka: HTMLElement[] = zdroje.map((z) => {
    const tl = Object.assign(document.createElement("button"), { type: "button", textContent: NAZVY_ZDROJU[z], onclick: () => prepni(z) });
    tl.setAttribute("role", "tab");
    tl.setAttribute("aria-selected", String(z === vybrana));
    if (vydani) tl.append(Object.assign(document.createElement("small"), { textContent: String(vydani.filter((v) => v.zdroj === z).length) }));
    return tl;
  });
  if (upravovany?.cizi) tlacitka.push(odkazVen("Goodreads", goodreads(dotaz)), odkazVen("Booklooker", booklooker(dotaz)));
  return tlacitka;
}
function vykresliZalozky(hleda = false) {
  $("#vydani-zalozky").replaceChildren(...zalozkyZdroju(hleda ? null : vysledkyVydani, zalozka, dotazVydani, (z) => ((zalozka = z), vykresliZalozky(), vykresliVydani())));
  $("#vydani-zalozky").hidden = false;
}

const IKONA_LUPA = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>';

/** Karty vydání – ve výběru přes celou obrazovku i přímo ve formuláři. Klepnutí vydání vybere, lupa v rohu otevře detail. */
function kartyVydani(vydani: Vydani[], detail: (v: Vydani) => void) {
  const rok = pole("rok").value.trim();
  return vydani.map((v) => {
    const tl = Object.assign(document.createElement("button"), { type: "button", className: "vydani-polozka", onclick: () => vyberVydani(v) });
    const nahled = Object.assign(document.createElement("span"), { className: "nahled" });
    const pismeno = Object.assign(document.createElement("b"), { textContent: v.nazev.charAt(0).toUpperCase() });
    if (v.obalka) {
      const obr = Object.assign(document.createElement("img"), { src: v.obalka, alt: "", loading: "lazy", referrerPolicy: "no-referrer" });
      obr.onerror = () => obr.replaceWith(pismeno);
      nahled.append(obr);
    } else nahled.append(pismeno);

    const text = Object.assign(document.createElement("span"), { className: "polozka-text" });
    const stitky = Object.assign(document.createElement("span"), { className: "stitky" });
    for (const [t, ok] of [[v.podleKodu ? "podle EAN" : "", true], [rok && v.rok === rok ? "sedí rok" : "", true], [v.nabidek ? nabidek(v.nabidek) : "", false]] as const) {
      if (t) stitky.append(Object.assign(document.createElement("span"), { className: `stitek${ok ? " stitek-ok" : ""}`, textContent: t }));
    }
    text.append(
      Object.assign(document.createElement("strong"), { textContent: v.nazev }),
      Object.assign(document.createElement("small"), { textContent: v.autor || "autor neuveden" }),
      Object.assign(document.createElement("small"), { className: "vydani-udaje", textContent: [v.rok, v.nakladatel, jazyk(v)].filter(Boolean).join(", ") || "rok a nakladatel neuvedeny" }),
      stitky,
    );
    tl.append(nahled, text);
    const lupa = Object.assign(document.createElement("button"), { type: "button", className: "vydani-lupa", innerHTML: IKONA_LUPA, onclick: () => detail(v) });
    lupa.setAttribute("aria-label", `Detail vydání ${[v.nazev, v.rok].filter(Boolean).join(", ")}`);
    return prvek("div", "vydani-obal", tl, lupa);
  });
}

/** Výsledky vybrané záložky (už seřazené podle shody). */
function vykresliVydani() {
  const vydani = vysledkyVydani.filter((v) => v.zdroj === zalozka);
  $("#vydani-vysledky").replaceChildren(...kartyVydani(vydani, ukazNahledVydani));
  if (!vydani.length && vysledkyVydani.length) {
    $("#vydani-vysledky").append(Object.assign(document.createElement("p"), { className: "vydani-stav", textContent: `Na ${NAZVY_ZDROJU[zalozka]} nic – zkuste druhou záložku.` }));
  }
  $("#vydani-seznam").scrollTop = 0;
}

async function stahniVydani(dotaz: string, cizi: boolean): Promise<Vydani[]> {
  const o = await fetch(`${PROSTREDNIK}/vydani?q=${encodeURIComponent(dotaz)}${cizi ? "&cizi=1" : ""}`, { signal: AbortSignal.timeout(30_000) });
  const data = await o.json();
  if (!o.ok || !Array.isArray(data.vydani)) throw new Error(data.chyba);
  // Při stejné shodě má přednost Databáze knih (řazení podle shody pořadí zachová).
  const zDatabaze = (v: Vydani) => Number(v.zdroj === "databazeknih");
  return (data.vydani as Vydani[]).filter((v) => ODKAZ_PORTALU.test(v.odkaz)).sort((a, b) => zDatabaze(b) - zDatabaze(a));
}

function ukazVysledky(vydani: Vydani[]) {
  vysledkyVydani = vydani;
  $("#vydani-stav").textContent = `${vydani.length} vydání – klepnutím vyberete, lupa otevře detail`;
  vykresliZalozky();
  vykresliVydani();
}

async function hledejVydani(dotaz: string) {
  const cislo = ++cisloHledani;
  const cizi = !!upravovany?.cizi;
  const stav = $("#vydani-stav");
  dotazVydani = dotaz;
  vysledkyVydani = [];
  zalozka = cizi ? "abebooks" : "databazeknih";
  stav.textContent = cizi ? "Hledám na AbeBooks…" : "Hledám na Databázi knih a Trhu knih…";
  $("#vydani-vysledky").replaceChildren();
  vykresliZalozky(true);
  let vydani: Vydani[];
  try {
    vydani = await stahniVydani(dotaz, cizi);
  } catch {
    if (cislo === cisloHledani) {
      stav.textContent = navigator.onLine ? "Portály teď neodpovídají – zkuste Hledat znovu." : "Jste bez internetu – vydání vyberete později (klepněte na knihu v seznamu).";
    }
    return;
  }
  if (cislo !== cisloHledani) return;

  const kod = !/\p{L}/u.test(dotaz);
  const serazene = seradVydani(vydani);
  // Otevře se záložka s nejlepší shodou (u EAN obvykle Databáze knih).
  zalozka = serazene[0]?.zdroj ?? zalozka;
  ukazVysledky(serazene);
  if (!vydani.length) stav.textContent = cizi ? "Na AbeBooks nic – zkuste Goodreads, Booklooker nebo jiný název."
    : kod ? "Podle kódu nic – napište název a autora." : "Nic nenalezeno – zkuste kratší název nebo jen příjmení autora.";
  if (!vydani.length) {
    if (kod) vstupVydani().value = pole("nazev").value.trim();
    vstupVydani().focus();
  }
}

const nabidek = (n: number) => `${n} ${n === 1 ? "nabídka" : n >= 2 && n <= 4 ? "nabídky" : "nabídek"}`;

/** AbeBooks do rámečku nejde – karta s údaji vydání a odkazy na AbeBooks, Goodreads a Booklooker. */
function kartaAbeBooks(v: Vydani) {
  const karta = Object.assign(document.createElement("div"), { className: "vydani-detail" });
  const obalka = Object.assign(document.createElement("span"), { className: "vydani-detail-obalka" });
  const pismeno = Object.assign(document.createElement("b"), { textContent: v.nazev.charAt(0).toUpperCase() });
  if (v.obalka) {
    const obr = Object.assign(document.createElement("img"), { src: v.obalka.replace("._SL300_.", "._SL600_."), alt: "", referrerPolicy: "no-referrer" });
    obr.onerror = () => obr.replaceWith(pismeno);
    obalka.append(obr);
  } else obalka.append(pismeno);

  const udaje = document.createElement("dl");
  for (const [popis, hodnota] of [["Autor", v.autor], ["Rok", v.rok], ["Nakladatel", v.nakladatel], ["Jazyk", jazyk(v)], ["Vazba", v.vazba], ["ISBN", v.isbn], ["Na AbeBooks", v.nabidek ? nabidek(v.nabidek) : ""]]) {
    if (hodnota) udaje.append(Object.assign(document.createElement("dt"), { textContent: popis }), Object.assign(document.createElement("dd"), { textContent: hodnota }));
  }
  // Goodreads a Booklooker: podle ISBN vydání rovnou kniha, jinak hledání názvu a autora.
  const dotaz = v.isbn || [v.nazev, v.autor].filter(Boolean).join(" ");
  const odkazy = Object.assign(document.createElement("div"), { className: "vydani-detail-odkazy" });
  odkazy.append(odkazVen("AbeBooks", v.odkaz), odkazVen("Goodreads", goodreads(dotaz)), odkazVen("Booklooker", booklooker(dotaz)));
  karta.append(
    obalka,
    Object.assign(document.createElement("h3"), { textContent: v.nazev }),
    udaje,
    odkazy,
    Object.assign(document.createElement("p"), { textContent: "AbeBooks, Goodreads ani Booklooker nedovolí zobrazit svou stránku v aplikaci – otevřou se v prohlížeči." }),
  );
  return karta;
}

/** Stránka vydání z portálu v rámečku, u AbeBooks karta (úroveň 3 v historii – Zpět vrátí na seznam). */
function ukazNahledVydani(v: Vydani) {
  nahledVydani = v;
  const ramec = Object.assign(document.createElement("iframe"), { src: v.odkaz, title: v.nazev, referrerPolicy: "no-referrer" });
  // Portál v rámečku nesmí přesměrovat aplikaci (bez allow-top-navigation); odkazy do nových oken smí.
  ramec.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox");
  const karta = v.zdroj === "abebooks";
  $("#vydani-ramec").classList.toggle("s-kartou", karta);
  $("#vydani-ramec").replaceChildren(karta ? kartaAbeBooks(v) : ramec);
  $("#vydani-nahled-nazev").textContent = v.nazev;
  $("#vydani-nahled-udaje").textContent = udajeVydani(v);
  $("#vydani-nadpis").textContent = NAZVY_ZDROJU[v.zdroj];
  Object.assign($<HTMLAnchorElement>("#vydani-venku"), { href: v.odkaz, hidden: false });
  $("#vydani-seznam").hidden = true;
  $("#vydani-nahled").hidden = false;
  history.pushState({ k4u: 3 }, "");
}

function zavriNahledVydani() {
  $("#vydani-ramec").replaceChildren(); // s rámečkem zmizí i jeho kroky v historii
  $("#vydani-nahled").hidden = true;
  $("#vydani-seznam").hidden = false;
  $("#vydani-venku").hidden = true;
  $("#vydani-nadpis").textContent = "Vydání";
}

$("#vydani-najit").addEventListener("click", otevriVydani);
$("#vydani-zmenit").addEventListener("click", otevriVydani);
$("#vydani-odebrat").addEventListener("click", () => {
  if (upravovany) upravovany.vydani = null;
  ukazVydani(null);
  hledejPrimo();
});
$("#vydani-karta-obalka").addEventListener("error", (e) => ((e.target as HTMLElement).hidden = true));
$("#vydani-hledat").addEventListener("submit", (e) => {
  e.preventDefault();
  const dotaz = vstupVydani().value.trim();
  if (dotaz.length < 2) return;
  vstupVydani().blur(); // schová klávesnici, ať jsou vidět výsledky
  hledejVydani(dotaz);
});
$("#vydani-zpet").addEventListener("click", () => {
  if ($("#vydani-nahled").hidden) return vydaniOkno.close();
  zavriNahledVydani();
  vlastniKrokZpet();
});
/** Přenese vydání do formuláře. U knihy s kódem jsou pole skrytá, ale uloží se – seznam pak ukáže název místo EAN. */
function pouzijVydani(v: Vydani) {
  if (!upravovany) return;
  upravovany.vydani = v;
  for (const k of ["nazev", "autor", "rok"] as const) if (v[k]) pole(k).value = v[k];
  ukazVydani(v);
  if (v.zdroj === "trhknih") upravovany.trhKnih = { id: v.odkaz.split("/").at(-1)!, odkaz: v.odkaz, nazev: v.nazev, autor: v.autor, rok: v.rok, nakladatel: v.nakladatel };
  else if (upravovany.typ === "nazev") upravovany.trhKnih = undefined;
  hledejNaTrhu();
}
/** Výběr klepnutím na kartu i přes „Tohle je ono“ v detailu. */
function vyberVydani(v: Vydani) {
  if (!upravovany) return;
  pouzijVydani(v);
  aktualizujUpozorneni();
  oznacRadky();
  navigator.vibrate?.(25);
  if (vydaniOkno.open) vydaniOkno.close();
  $("#vydani-karta").scrollIntoView({ block: "center" }); // seznam vydání zmizel – ať je vidět, co je vybrané, a ceny pod tím
}
$("#vydani-potvrdit").addEventListener("click", () => nahledVydani && vyberVydani(nahledVydani));
// Zavření (×, Esc, „Tohle je ono“) vrátí historii na úroveň formuláře; po Zpět už tam je.
vydaniOkno.addEventListener("close", () => {
  zavriNahledVydani();
  cisloHledani++;
  const uroven = history.state?.k4u ?? 0;
  if (uroven >= 2) vlastniKrokZpet(uroven - 1);
});

/* ---------- kniha bez ISBN: vydání samo přímo ve formuláři ----------
   Hledá se samo podle názvu a autora; klepnutí vydání vybere, lupa otevře jeho stránku – stejně jako v okně. */

const PRIMO_KARET = 3; // zbytek je v okně, ať zůstanou po ruce i ceny
let primo: { dotaz: string; vydani: Vydani[]; zalozka: Vydani["zdroj"]; stav: string };
let cisloPrimo = 0; // starší hledání, které doběhne později, už nic nevykreslí

function vykresliPrimo() {
  const ukaz = !!PROSTREDNIK && upravovany?.typ === "nazev" && !upravovany.vydani && !!primo.dotaz;
  $("#primo").hidden = !ukaz;
  if (!ukaz) return;
  $("#vydani-najit").hidden = true;
  const hotovo = primo.vydani.length > 0;
  const vydani = seradVydani(primo.vydani).filter((v) => v.zdroj === primo.zalozka);
  $("#primo-zalozky").replaceChildren(...zalozkyZdroju(hotovo ? primo.vydani : null, primo.zalozka, primo.dotaz, (z) => ((primo.zalozka = z), vykresliPrimo())));
  $("#primo-zalozky").hidden = !hotovo && !upravovany!.cizi;
  $("#primo-stav").textContent = hotovo && !vydani.length ? `Na ${NAZVY_ZDROJU[primo.zalozka]} nic – zkuste druhou záložku.` : primo.stav;
  $("#primo-vysledky").replaceChildren(...kartyVydani(vydani.slice(0, PRIMO_KARET), (v) => (otevriVydani(), ukazNahledVydani(v))));
  $("#primo-vse").textContent = vydani.length > PRIMO_KARET ? `Všech ${vydani.length} vydání` : "Hledat jinak";
}

async function hledejPrimo() {
  const cislo = ++cisloPrimo;
  const kniha = upravovany;
  if (!PROSTREDNIK || kniha?.typ !== "nazev") return;
  const dotaz = pole("nazev").value.trim().length >= 2 ? dotazKnihy() : "";
  if (dotaz && dotaz === primo.dotaz && primo.vydani.length) return vykresliPrimo(); // změnil se jen rok – stačí přeřadit
  const cizi = !!kniha.cizi;
  primo = { dotaz, vydani: [], zalozka: cizi ? "abebooks" : "databazeknih", stav: cizi ? "Hledám na AbeBooks…" : "Hledám na Databázi knih a Trhu knih…" };
  ukazVydani(kniha.vydani ?? null);
  if (!dotaz || kniha.vydani) return;
  let vydani: Vydani[] = [];
  let stav = "Nic nenalezeno – zkontrolujte název a autora.";
  try {
    vydani = await stahniVydani(dotaz, cizi);
  } catch {
    stav = navigator.onLine ? "Portály teď neodpovídají – zkuste to tlačítkem níž." : "Jste bez internetu – vydání vyberete později.";
  }
  if (cislo !== cisloPrimo || upravovany !== kniha || !formular.open) return;
  // Otevře se záložka s nejlepší shodou.
  primo = { dotaz, vydani, zalozka: seradVydani(vydani)[0]?.zdroj ?? primo.zalozka, stav: vydani.length ? "" : stav };
  vykresliPrimo();
}
$("#primo-vse").addEventListener("click", otevriVydani);

/* ---------- naskenované ISBN: údaje z Databáze knih a ceny z Trhu knih samy, bez klepnutí ---------- */

const JE_ISBN = /^(97[89]\d{10}|\d{9}[\dX])$/;
const isbnKnihy = () => {
  const kod = cislice(pole("ean").value);
  return upravovany?.typ === "kod" && !upravovany.cizi && JE_ISBN.test(kod) ? kod : "";
};

function nactiPodleIsbn() {
  const isbn = isbnKnihy();
  vymazCeny();
  $("#ceny").hidden = !isbn;
  pole("cena").placeholder = "doplní PC";
  if (!isbn) return;
  nactiCeny(isbn);
  if (PROSTREDNIK && upravovany!.vydani === undefined) nactiUdaje(isbn); // null = vydání odebrané ručně
}
// Kód zadaný nebo opravený ručně: údaje předchozího kódu už neplatí.
pole("ean").addEventListener("change", () => {
  if (!upravovany) return;
  upravovany.vydani = undefined;
  for (const k of ["nazev", "autor", "rok"] as const) pole(k).value = "";
  ukazVydani(null);
  nactiPodleIsbn();
});

/** Údaje se u ISBN berou vždy z Databáze knih – jen z vydání nalezeného přesně podle kódu. */
async function nactiUdaje(isbn: string) {
  const kniha = upravovany!;
  const popis = $("#vydani-najit-popis");
  const plati = () => upravovany === kniha && formular.open && isbnKnihy() === isbn;
  popis.textContent = "Načítám údaje z Databáze knih…";
  $("#vydani-najit").classList.add("hleda");
  let v: Vydani | undefined;
  let zprava = "V Databázi knih podle ISBN není – klepněte a vyberte ručně";
  try {
    v = (await stahniVydani(isbn, false)).find((x) => x.zdroj === "databazeknih" && x.podleKodu);
  } catch {
    zprava = navigator.onLine ? "Databáze knih teď neodpovídá – klepnutím zkuste znovu" : "Bez internetu – údaje se načtou, až knihu znovu otevřete";
  }
  if (plati()) {
    if (kniha.vydani !== undefined) return; // mezitím vybrané ručně
    if (v) return pouzijVydani(v);
    popis.textContent = zprava;
    $("#vydani-najit").classList.remove("hleda");
  } else if (v) {
    // Kniha uložená dřív, než údaje dorazily (rychlé „Uložit + skenovat“).
    await doplnUlozenou(kniha.id, (s) => (s.vydani === undefined && cislice(s.ean) === isbn ? { vydani: v, nazev: v.nazev, autor: v.autor, rok: v.rok } : {}));
  }
}

type Ceny = { nalezeno: boolean; odkaz: string; nabidky: { cena: number; vase: boolean }[]; antikvariat: { nazev: string; cena: number } | null };

/* Doporučená cena se vyplní sama; cenu napsanou (nebo smazanou) ručně už nic nepřepíše. */
let cenaRucne = false;
pole("cena").addEventListener("input", () => (cenaRucne = true));
function vyplnCenu(cena: number) {
  if (cenaRucne) return;
  pole("cena").value = cena ? String(cena) : "";
}

/** Smaže ceny předchozí knihy, než se načtou nové. */
function vymazCeny() {
  vyplnCenu(0);
  $("#ceny-nabidky").textContent = "";
  $("#ceny-doporucena").textContent = "";
  $("#ceny-doporucena").classList.remove("s-cenou");
}

/** Google automatické dotazy blokuje, proto jen odkaz s připraveným hledáním. */
const odkazyNaCeny = (trh: string, dotaz: string) =>
  $("#ceny-odkazy").replaceChildren(odkazVen("Trh knih", trh, "odkaz-trh"), odkazVen("Google", `https://www.google.com/search?q=${encodeURIComponent(`${dotaz} kniha cena`)}`, "odkaz-google"));

/**
 * Doporučená prodejní cena, aby se kniha brzy prodala: o 10 Kč pod nejlevnější běžnou cizí nabídkou (počítá se i antikvariát).
 * U aspoň čtyř cen se přeskočí podstřelené kusy – pod polovinou mediánu, nejvýš čtvrtina nabídek (bývají poškozené a rychle zmizí).
 */
const CENA_MINIMUM = Number(document.body.dataset.minimum) || 0;
function doporucenaCena(nabidky: Ceny["nabidky"], antikvariat: Ceny["antikvariat"]) {
  const ceny = nabidky.filter((n) => !n.vase).map((n) => n.cena);
  if (antikvariat) ceny.push(antikvariat.cena);
  if (!ceny.length) return 0;
  ceny.sort((a, b) => a - b);
  const median = (ceny[(ceny.length - 1) >> 1] + ceny[ceny.length >> 1]) / 2;
  const podstrelene = Math.min(ceny.filter((c) => c < median / 2).length, Math.floor(ceny.length / 4));
  return Math.max(CENA_MINIMUM, ceny[podstrelene] - 10);
}
const prvek = (znacka: string, trida: string, ...obsah: (string | Node)[]) => {
  const el = Object.assign(document.createElement(znacka), { className: trida });
  el.append(...obsah);
  return el;
};

/** Zelený pruh: velká doporučená cena a vedle ní rozptyl nabídek. */
function ukazDoporucenou(nabidky: Ceny["nabidky"], antikvariat: Ceny["antikvariat"], rozsah: string) {
  const cena = doporucenaCena(nabidky, antikvariat);
  const pruh = $("#ceny-doporucena");
  pruh.classList.toggle("s-cenou", cena > 0);
  vyplnCenu(cena);
  if (!cena) return pruh.replaceChildren("Doporučenou cenu není z čeho spočítat – zvolte ji sami.");
  pruh.replaceChildren(prvek("span", "", prvek("small", "", "Doporučená cena"), prvek("strong", "", `${cena} Kč`), prvek("small", "", "pro rychlý prodej")));
  if (rozsah) pruh.append(prvek("span", "ceny-rozsah", prvek("small", "", "Nabízí se za"), prvek("b", "", `${rozsah} Kč`)));
}

/** Nabídky z Trhu knih jako barevné štítky (stejné ceny sloučené) a nápověda v poli Cena. */
function ukazNabidky({ nabidky: n, antikvariat }: Pick<Ceny, "nabidky" | "antikvariat">) {
  const rozsah = !n.length ? "" : n[0].cena === n.at(-1)!.cena ? `${n[0].cena}` : `${n[0].cena}–${n.at(-1)!.cena}`;
  $("#ceny-rozptyl").textContent = n.length ? nabidek(n.length) : "teď nikdo nenabízí";
  if (rozsah) pole("cena").placeholder = rozsah;
  const stitky: HTMLElement[] = [];
  for (const cena of new Set(n.filter((x) => !x.vase).map((x) => x.cena))) {
    const kolik = n.filter((x) => !x.vase && x.cena === cena).length;
    const nejlevnejsi = n.length > 1 && cena === n[0].cena;
    stitky.push(prvek("span", `cenovka${nejlevnejsi ? " cenovka-min" : ""}`, `${cena} Kč`, ...(kolik > 1 ? [prvek("small", "", `${kolik}×`)] : []), ...(nejlevnejsi ? [prvek("small", "", "nejlevnější")] : [])));
  }
  for (const x of n) if (x.vase) stitky.push(prvek("span", "cenovka cenovka-vase", `${x.cena} Kč`, prvek("small", "", "vaše")));
  if (antikvariat) stitky.push(prvek("span", "cenovka cenovka-obchod", `${antikvariat.cena} Kč`, prvek("small", "", antikvariat.nazev)));
  $("#ceny-nabidky").replaceChildren(...stitky);
  ukazDoporucenou(n, antikvariat, rozsah);
}

/** Nabídky podle ISBN; null = bez signálu nebo Trh knih neodpovídá. */
async function stahniCeny(isbn: string): Promise<Ceny | null> {
  try {
    const o = await fetch(`${API}/ceny?ean=${isbn}`, { headers: { Authorization: `Bearer ${token()}` }, signal: AbortSignal.timeout(20_000) });
    if (o.status === 401) odhlas();
    return o.ok ? await o.json() : null;
  } catch {
    return null;
  }
}

async function nactiCeny(isbn: string) {
  const kniha = upravovany;
  const rozptyl = $("#ceny-rozptyl");
  const odkazy = (trh: string) => odkazyNaCeny(trh, isbn);
  odkazy(`https://www.trhknih.cz/hledat?q=${isbn}`);
  vymazCeny();
  rozptyl.textContent = API ? "Načítám ceny…" : "";
  if (!API) return;
  const data = await stahniCeny(isbn);
  if (upravovany !== kniha || isbnKnihy() !== isbn) return;
  if (!data) return void (rozptyl.textContent = navigator.onLine ? "ceny se nenačetly" : "bez internetu");
  if (ODKAZ_PORTALU.test(data.odkaz)) odkazy(data.odkaz);
  ukazNabidky(data);
  if (!data.nalezeno) rozptyl.textContent = "kniha nenalezena";
}

/* ---------- kniha bez ISBN: na Trhu knih podle názvu, autora a roku ----------
   Ceny se ukážou samy jen u jediného vydání, kde sedí všechno. Jinak vybírá uživatel – vydání z jiného roku
   může stát úplně jinak. Vybrané vydání (`trhKnih`) jde v ZIPu do PC, které k němu přidá nabídku. */

type Hledani = {
  vybrane: TrhVydani | null; vydani: TrhVydani[]; ceny: Ceny | null; odkaz: string;
  jina: { rok: string; nakladatel: string; cena: number; odkaz: string }[];
};
const POPIS_POLE = { nazev: "název", autor: "autora", rok: "rok" } as const;
type KlicPole = keyof typeof POPIS_POLE;
const KLICE = Object.keys(POPIS_POLE) as KlicPole[];
let casovacTrhu = 0;
let cisloTrhu = 0; // starší hledání, které doběhne později, už nic nevykreslí
let moznostiTrhu: TrhVydani[] = [];

const udajeKnihy = () => Object.fromEntries(KLICE.map((k) => [k, pole(k).value.trim()])) as Record<KlicPole, string>;
const jeRok = (rok: string) => /^(1[4-9]|20)\d\d$/.test(rok);

/** Co chybí, aby šla kniha poznat jistě – pole se zvýrazní a klepnutí na hlášku do prvního skočí. */
function ukazChybi() {
  const u = udajeKnihy();
  const zacato = KLICE.some((k) => u[k]);
  const chybi = zacato && upravovany?.typ === "nazev" && !upravovany.cizi && !upravovany.trhKnih ? KLICE.filter((k) => (k === "rok" ? !jeRok(u.rok) : !u[k])) : [];
  for (const k of KLICE) pole(k).classList.toggle("chybi-pole", chybi.includes(k));
  const el = $("#chybi");
  el.hidden = !chybi.length;
  el.textContent = chybi.length ? `Doplňte ${chybi.map((k) => POPIS_POLE[k]).join(" a ").replace(/ a (?=.* a )/, ", ")} – bez toho knihu na Trhu knih nepoznám jistě.` : "";
}
$("#chybi").addEventListener("click", () => {
  const prvni = KLICE.map((k) => pole(k)).find((p) => p.classList.contains("chybi-pole"));
  prvni?.focus();
  prvni?.select();
});

/** Opravený údaj = jiná kniha: dosavadní vybrané vydání neplatí a hledá se znovu. */
function udajeZmeneny(zaMs = 900) {
  if (upravovany?.typ !== "nazev") return;
  upravovany.trhKnih = undefined;
  cisloTrhu++;
  ukazChybi();
  clearTimeout(casovacTrhu);
  casovacTrhu = setTimeout(() => (hledejNaTrhu(), hledejPrimo()), zaMs);
}
for (const k of KLICE) pole(k).addEventListener("input", () => udajeZmeneny());

/** Dotaz na Worker; null = bez signálu nebo Trh knih neodpovídá. */
async function dotazNaTrh(u: Record<KlicPole, string>, id = ""): Promise<Hledani | null> {
  try {
    const dotaz = new URLSearchParams({ nazev: u.nazev, autor: u.autor, rok: jeRok(u.rok) ? u.rok : "", vydani: id });
    const o = await fetch(`${API}/hledej?${dotaz}`, { headers: { Authorization: `Bearer ${token()}` }, signal: AbortSignal.timeout(30_000) });
    if (o.status === 401) odhlas();
    return o.ok ? await o.json() : null;
  } catch {
    return null;
  }
}

async function hledejNaTrhu() {
  clearTimeout(casovacTrhu);
  if (!upravovany || upravovany.typ !== "nazev") {
    $("#ceny-jina").textContent = "";
    $("#trh-vybrane").hidden = $("#trh-vyber").hidden = true;
    return;
  }
  const kniha = upravovany;
  const cislo = ++cisloTrhu;
  const u = udajeKnihy();
  const plati = () => cislo === cisloTrhu && upravovany === kniha && formular.open;
  const text = [u.nazev, u.autor, u.rok].filter(Boolean).join(" ");
  ukazChybi();
  ukazVyberTrhu(null);
  pole("cena").placeholder = "doplní PC";
  vymazCeny();
  $("#ceny").hidden = !!kniha.cizi || u.nazev.length < 2;
  if ($("#ceny").hidden) return;
  odkazyNaCeny(kniha.trhKnih?.odkaz ?? `https://www.trhknih.cz/hledat?q=${encodeURIComponent([u.nazev, u.autor].filter(Boolean).join(" "))}`, text);
  $("#ceny-rozptyl").textContent = API ? "Hledám…" : "";
  if (!API) return;

  const data = await dotazNaTrh(u, kniha.trhKnih?.id);
  if (!plati()) return;
  if (!data) return void ($("#ceny-rozptyl").textContent = navigator.onLine ? "ceny se nenačetly" : "bez internetu");
  moznostiTrhu = data.vydani;
  // Odmítnuté vydání (null) se samo znovu nevybere.
  if (data.vybrane && kniha.trhKnih !== null) {
    kniha.trhKnih = { ...kniha.trhKnih, ...data.vybrane };
    ukazChybi();
    ukazVyberTrhu(kniha.trhKnih);
    if (ODKAZ_PORTALU.test(data.odkaz)) odkazyNaCeny(data.odkaz, text);
    if (data.ceny) ukazNabidky(data.ceny);
    else $("#ceny-rozptyl").textContent = "ceny se nenačetly";
  } else {
    ukazVyberTrhu(null, jeRok(u.rok) && !moznostiTrhu.some((v) => v.rok === u.rok) ? `Z roku ${u.rok} tam není – jen jiná vydání:` : "Která to je? Porovnejte rok a nakladatele:");
    $("#ceny-rozptyl").textContent = moznostiTrhu.length ? "vyberte knihu" : "kniha nenalezena";
    if (!moznostiTrhu.length) $("#ceny-nabidky").textContent = "Zkontrolujte název a autora – po opravě hledám znovu.";
  }
  // Málo nabídek: pro představu i jiná vydání, ale jasně oddělená od cen téhle knihy.
  const malo = !data.vybrane || (data.ceny?.nabidky.length ?? 0) < 2;
  $("#ceny-jina").textContent = malo && data.jina.length && (data.vybrane || !moznostiTrhu.some((v) => v.cena))
    ? `Jiná vydání (jen orientačně): ${data.jina.map((v) => `${v.rok || "bez roku"} od ${v.cena} Kč`).join(" · ")}` : "";
}

/** Vybraná kniha s „Není to ono“, nebo možnosti k výběru. */
function ukazVyberTrhu(vybrane: TrhVydani | null, nadpis = "") {
  $("#ceny-jina").textContent = "";
  $("#trh-vybrane").hidden = !vybrane;
  $("#trh-vybrane-udaje").textContent = vybrane ? [vybrane.nazev, vybrane.rok, vybrane.nakladatel].filter(Boolean).join(" · ") || "Vybraná kniha" : "";
  const vyber = $("#trh-vyber");
  vyber.hidden = !!vybrane || !nadpis || !moznostiTrhu.length;
  if (vyber.hidden) return vyber.replaceChildren();
  vyber.replaceChildren(
    Object.assign(document.createElement("small"), { textContent: nadpis }),
    ...moznostiTrhu.map((v) => {
      const tl = Object.assign(document.createElement("button"), { type: "button", className: "trh-moznost", onclick: () => vyberNaTrhu(v) });
      const obalka = Object.assign(document.createElement("span"), { className: "nahled" });
      if (v.obalka) obalka.append(Object.assign(document.createElement("img"), { src: v.obalka, alt: "", loading: "lazy", referrerPolicy: "no-referrer" }));
      else obalka.append(Object.assign(document.createElement("b"), { textContent: (v.nazev ?? "?").charAt(0).toUpperCase() }));
      const popis = Object.assign(document.createElement("span"), { className: "trh-popis" });
      popis.append(
        Object.assign(document.createElement("strong"), { textContent: [v.rok || "rok neuveden", v.nakladatel].filter(Boolean).join(" · ") }),
        Object.assign(document.createElement("small"), { textContent: [v.nazev, v.podtitul].filter(Boolean).join(" – ") }),
      );
      tl.append(obalka, popis, Object.assign(document.createElement("span"), { className: "trh-cena", textContent: v.cena ? `od ${v.cena} Kč` : "bez nabídky" }));
      return tl;
    }),
  );
}

/** Uživatel vybral knihu: rok a autor se doplní podle ní (drží ji v ruce) a načtou se její ceny. */
function vyberNaTrhu(v: TrhVydani) {
  if (!upravovany) return;
  upravovany.trhKnih = v;
  if (v.rok) pole("rok").value = v.rok;
  if (v.autor && !pole("autor").value.trim()) pole("autor").value = v.autor;
  navigator.vibrate?.(25);
  hledejNaTrhu();
  hledejPrimo();
}

$("#trh-neni").addEventListener("click", () => {
  if (!upravovany) return;
  upravovany.trhKnih = null;
  hledejNaTrhu();
});

/** Kniha uložená dřív, než hledání doběhlo (rychlé „Uložit + další“) – jistá shoda a doporučená cena se doplní na pozadí. */
async function dohledejUlozenou(sken: Sken, chceCenu: boolean) {
  if (!API || sken.cizi) return;
  let ceny: Ceny | null = null;
  let vybrane: TrhVydani | null = null;
  if (sken.typ === "kod") {
    const isbn = cislice(sken.ean);
    if (!chceCenu || !JE_ISBN.test(isbn)) return;
    ceny = await stahniCeny(isbn);
  } else {
    const hledat = sken.trhKnih === undefined && !!sken.nazev && !!sken.autor && jeRok(sken.rok);
    if (!hledat && !(chceCenu && sken.trhKnih)) return;
    const data = await dotazNaTrh(sken, sken.trhKnih?.id);
    if (!data?.vybrane) return;
    vybrane = data.vybrane;
    ceny = data.ceny;
  }
  const cena = chceCenu && ceny ? doporucenaCena(ceny.nabidky, ceny.antikvariat) : 0;
  await doplnUlozenou(sken.id, (s) => {
    if (s.ean !== sken.ean || (sken.typ === "nazev" && !KLICE.every((k) => s[k] === sken[k]))) return {}; // mezitím upravená
    return { ...(vybrane && s.trhKnih === undefined ? { trhKnih: vybrane } : {}), ...(cena && !s.cena ? { cena: String(cena) } : {}) };
  });
}

/* ---------- ořez obálky na poměr 2 : 3 (jako obálky na webu) ---------- */

const POMER = 3 / 2; // výška ku šířce
/** Výřez v pixelech (otočené) zdrojové fotky. */
type Vyrez = { x: number; y: number; sirka: number };
type ZdrojObalky = { foto: Blob; otoceni: number; vyrez: Vyrez | null };

const orezPlatno = $<HTMLCanvasElement>("#orez-platno");
const kresba = orezPlatno.getContext("2d")!;
let zdroj: HTMLCanvasElement | null = null; // fotka v editoru, delší strana max. 2000 px
let otoceni = 0; // ve čtvrtotáčkách po směru hodin
// Rámeček a střed fotky v CSS pixelech plátna, m = kolik pixelů obrazovky na pixel fotky.
const ramecek = { x: 0, y: 0, s: 0, v: 0 };
const fotka = { cx: 0, cy: 0, m: 1 };
const prsty = new Map<number, { x: number; y: number }>();
let orezHotovo = (_: boolean) => {};

/** „Celá fotka“ = vejde se do rámečku celá (zbytek bílý), „vyplnit“ = vyplní rámeček bez okrajů. */
const meritka = () => ({
  cela: Math.min(ramecek.s / zdroj!.width, ramecek.v / zdroj!.height),
  vyplnit: Math.max(ramecek.s / zdroj!.width, ramecek.v / zdroj!.height),
});

function otoc(platno: HTMLCanvasElement, ctvrtin: number) {
  if (!(ctvrtin % 4)) return platno;
  const nove = Object.assign(document.createElement("canvas"), ctvrtin % 2 ? { width: platno.height, height: platno.width } : { width: platno.width, height: platno.height });
  const k = nove.getContext("2d")!;
  k.translate(nove.width / 2, nove.height / 2);
  k.rotate((ctvrtin * Math.PI) / 2);
  k.drawImage(platno, -platno.width / 2, -platno.height / 2);
  return nove;
}

const vyrez = (): Vyrez => ({
  x: (ramecek.x - fotka.cx) / fotka.m + zdroj!.width / 2,
  y: (ramecek.y - fotka.cy) / fotka.m + zdroj!.height / 2,
  sirka: ramecek.s / fotka.m,
});
function nastavVyrez(v: Vyrez) {
  fotka.m = ramecek.s / v.sirka;
  fotka.cx = ramecek.x + (zdroj!.width / 2 - v.x) * fotka.m;
  fotka.cy = ramecek.y + (zdroj!.height / 2 - v.y) * fotka.m;
  omez();
}

/** Fotka nesmí v rámečku nechat díru – menší než rámeček zůstane uprostřed. */
function omez() {
  const { cela, vyplnit } = meritka();
  fotka.m = Math.min(Math.max(fotka.m, cela), vyplnit * 6);
  const osa = (stred: number, delka: number, zacatek: number, okno: number) =>
    delka <= okno ? zacatek + okno / 2 : Math.min(Math.max(stred, zacatek + okno - delka / 2), zacatek + delka / 2);
  fotka.cx = osa(fotka.cx, zdroj!.width * fotka.m, ramecek.x, ramecek.s);
  fotka.cy = osa(fotka.cy, zdroj!.height * fotka.m, ramecek.y, ramecek.v);
  $("#orez-cela").setAttribute("aria-pressed", String(fotka.m <= cela * 1.001));
}

function vycentruj(m: number) {
  fotka.m = m;
  fotka.cx = ramecek.x + ramecek.s / 2;
  fotka.cy = ramecek.y + ramecek.v / 2;
  omez();
  kresli();
}

/** Velikost plátna a rámečku podle obrazovky; `zachovat` = stejný výřez i po otočení telefonu. */
function rozmer(zachovat = true) {
  const v = zachovat ? vyrez() : null;
  const { clientWidth: s, clientHeight: h } = orezPlatno;
  orezPlatno.width = Math.round(s * devicePixelRatio);
  orezPlatno.height = Math.round(h * devicePixelRatio);
  ramecek.v = Math.max(60, Math.min(h - 32, (s - 88) * POMER));
  ramecek.s = ramecek.v / POMER;
  ramecek.x = (s - ramecek.s) / 2;
  ramecek.y = (h - ramecek.v) / 2;
  if (v) nastavVyrez(v);
  kresli();
}

function kresli() {
  if (!zdroj) return;
  const k = kresba;
  const { clientWidth: s, clientHeight: v } = orezPlatno;
  const { x, y, s: rs, v: rv } = ramecek;
  k.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
  k.fillStyle = "#000";
  k.fillRect(0, 0, s, v);
  k.fillStyle = "#fff"; // bílé okraje, když je vidět celá fotka
  k.fillRect(x, y, rs, rv);
  const w = zdroj.width * fotka.m;
  const h = zdroj.height * fotka.m;
  k.imageSmoothingQuality = "high";
  k.drawImage(zdroj, fotka.cx - w / 2, fotka.cy - h / 2, w, h);
  // Mimo rámeček je fotka vidět celá, jen ztmavená.
  k.fillStyle = "rgba(0,0,0,0.6)";
  k.beginPath();
  k.rect(0, 0, s, v);
  k.rect(x, y, rs, rv);
  k.fill("evenodd");
  // Při posouvání pomocné třetiny.
  if (prsty.size) {
    k.strokeStyle = "rgba(255,255,255,0.35)";
    k.lineWidth = 1;
    k.beginPath();
    for (const t of [1 / 3, 2 / 3]) {
      k.moveTo(x + rs * t, y);
      k.lineTo(x + rs * t, y + rv);
      k.moveTo(x, y + rv * t);
      k.lineTo(x + rs, y + rv * t);
    }
    k.stroke();
  }
  k.strokeStyle = "rgba(255,255,255,0.9)";
  k.lineWidth = 1.5;
  k.strokeRect(x, y, rs, rv);
  // Silné rohy.
  const r = 22;
  k.lineWidth = 4;
  k.lineCap = "round";
  k.beginPath();
  for (const [rx, ry, sx, sy] of [[x, y, 1, 1], [x + rs, y, -1, 1], [x, y + rv, 1, -1], [x + rs, y + rv, -1, -1]]) {
    k.moveTo(rx + sx * r, ry);
    k.lineTo(rx, ry);
    k.lineTo(rx, ry + sy * r);
  }
  k.stroke();
}

/** Přiblížení `k`× kolem bodu (x, y) a posun o (dx, dy). */
function zmen(k: number, x: number, y: number, dx = 0, dy = 0) {
  const { cela, vyplnit } = meritka();
  const m = Math.min(Math.max(fotka.m * k, cela), vyplnit * 6);
  k = m / fotka.m;
  fotka.m = m;
  fotka.cx = x + (fotka.cx + dx - x) * k;
  fotka.cy = y + (fotka.cy + dy - y) * k;
  omez();
  kresli();
}

const bodPrstu = (e: PointerEvent | WheelEvent) => {
  const o = orezPlatno.getBoundingClientRect();
  return { x: e.clientX - o.left, y: e.clientY - o.top };
};
function gesto() {
  const b = [...prsty.values()].slice(0, 2);
  return {
    x: b.reduce((s, p) => s + p.x, 0) / b.length,
    y: b.reduce((s, p) => s + p.y, 0) / b.length,
    vzdalenost: b.length > 1 ? Math.hypot(b[0].x - b[1].x, b[0].y - b[1].y) : 0,
  };
}
orezPlatno.addEventListener("pointerdown", (e) => {
  orezPlatno.setPointerCapture(e.pointerId);
  prsty.set(e.pointerId, bodPrstu(e));
  kresli();
});
orezPlatno.addEventListener("pointermove", (e) => {
  if (!prsty.has(e.pointerId)) return;
  const pred = gesto();
  prsty.set(e.pointerId, bodPrstu(e));
  const po = gesto();
  zmen(pred.vzdalenost && po.vzdalenost ? po.vzdalenost / pred.vzdalenost : 1, po.x, po.y, po.x - pred.x, po.y - pred.y);
});
for (const udalost of ["pointerup", "pointercancel"]) {
  orezPlatno.addEventListener(udalost, (e) => {
    prsty.delete((e as PointerEvent).pointerId);
    kresli();
  });
}
// Na počítači kolečkem myši.
orezPlatno.addEventListener("wheel", (e) => {
  e.preventDefault();
  const { x, y } = bodPrstu(e);
  zmen(Math.exp(-e.deltaY * 0.0015), x, y);
}, { passive: false });

$("#orez-otocit").addEventListener("click", () => {
  otoceni = (otoceni + 1) % 4;
  zdroj = otoc(zdroj!, 1);
  vycentruj(meritka().vyplnit);
});
$("#orez-cela").addEventListener("click", () => {
  const { cela, vyplnit } = meritka();
  vycentruj(fotka.m <= cela * 1.001 ? vyplnit : cela);
});
$("#orez-zrusit").addEventListener("click", () => orez.close());
$("#orez-hotovo").addEventListener("click", () => orez.close("ok"));
orez.addEventListener("close", () => {
  prsty.clear();
  if (history.state?.k4u === 2) vlastniKrokZpet();
  orezHotovo(orez.returnValue === "ok");
  orez.returnValue = "";
});
addEventListener("resize", () => orez.open && rozmer());

/** Výřez do obrázku: šířka nejvýš 800 px (na webu stačí), poměr 2 : 3. */
function vyriznout() {
  const v = vyrez();
  const sirka = Math.max(1, Math.round(Math.min(800, v.sirka)));
  const vystup = Object.assign(document.createElement("canvas"), { width: sirka, height: Math.round(sirka * POMER) });
  const k = vystup.getContext("2d")!;
  k.fillStyle = "#fff";
  k.fillRect(0, 0, vystup.width, vystup.height);
  k.imageSmoothingQuality = "high";
  const n = sirka / v.sirka;
  k.drawImage(zdroj!, -v.x * n, -v.y * n, zdroj!.width * n, zdroj!.height * n);
  return naObrazek(vystup);
}

/** Otevře editor ořezu; vrátí oříznutou obálku a stav pro pozdější úpravu, nebo null (Zrušit). */
async function oriznout(z: ZdrojObalky): Promise<{ foto: Blob; zdroj: ZdrojObalky } | null> {
  otoceni = z.otoceni;
  zdroj = otoc(await naPlatno(z.foto, 2000), otoceni);
  orez.returnValue = "";
  orez.showModal();
  history.pushState({ k4u: 2 }, "");
  rozmer(false);
  if (z.vyrez) nastavVyrez(z.vyrez);
  else vycentruj(meritka().vyplnit);
  kresli();
  const ok = await new Promise<boolean>((r) => (orezHotovo = r));
  const vysledek = ok ? { foto: await vyriznout(), zdroj: { foto: z.foto, otoceni, vyrez: vyrez() } } : null;
  uvolni(zdroj);
  zdroj = null;
  return vysledek;
}

/* ---------- OCR: název z fotky (PaddleOCR ve vlastním vlákně, čeština, vše z našeho webu) ---------- */

type OcrRadek = { text: string; jistota: number; y: number; vyska: number };

let ocr: Worker | null = null;
let ocrPrubeh = (_: string): unknown => undefined;

function vlakno() {
  ocr ??= new Worker(new URL("./ocr-vlakno.ts", import.meta.url), { type: "module" });
  return ocr;
}

/** Pošle obrázek do vlákna a počká na řádky textu (průběh hlásí přes ocrPrubeh). Úlohy jdou po jedné, ať se výsledky nepomíchají. */
let ocrRada: Promise<unknown> = Promise.resolve();
function ocrUloha(zprava: object, prenos: Transferable[] = []): Promise<OcrRadek[]> {
  const uloha = ocrRada.then(() => spustOcr(zprava, prenos));
  ocrRada = uloha.catch(() => {});
  return uloha;
}
function spustOcr(zprava: object, prenos: Transferable[]): Promise<OcrRadek[]> {
  const w = vlakno();
  return new Promise((hotovo, chyba) => {
    w.onerror = () => {
      ocr = null; // vlákno se nenačetlo – příště zkusit znovu
      chyba(new Error("vlákno OCR spadlo"));
    };
    w.onmessage = ({ data }) => {
      if (data.typ === "stav") ocrPrubeh(data.text);
      else if (data.typ === "vysledek") hotovo(data.radky);
      else chyba(new Error(data.text));
    };
    w.postMessage({ cesta: document.body.dataset.ocr, ...zprava }, prenos);
  });
}

/** „BYLO NÁS PĚT“ → „Bylo nás pět“; odstraní šum na krajích. */
function vycisti(text: string) {
  let t = text.replace(/[|_~^*<>{}[\]\\]/g, " ").replace(/\s+/g, " ").trim().replace(/^[^\p{L}\p{N}„"(]+|[^\p{L}\p{N}.!?)"“]+$/gu, "");
  const pismena = t.replace(/[^\p{L}]/gu, "");
  // Velkými písmeny (i kapitálky, kde OCR pár písmen přečte jako malá: „POSlEdNÍ“).
  const velkych = pismena.replace(/[^\p{Lu}]/gu, "").length;
  if (pismena.length > 3 && velkych >= pismena.length * 0.7) t = t.charAt(0) + t.slice(1).toLocaleLowerCase("cs");
  return t;
}

/* Oprava češtiny: model čte latinku pro desítky jazyků a u velkých písmen plete háčky a čárky
   (PĚT → PÉT, Ď → D, Ž → Ż). Cizí znaky se převedou na české a slova se porovnají se slovy
   z názvů a autorů v katalogu – když se liší jen diakritikou, vezme se česká podoba z katalogu. */
const CIZI_ZNAKY: Record<string, string> = {
  ż: "ž", ź: "ž", ś: "š", ć: "č", ń: "ň", ñ: "ň", ł: "l", ľ: "l", ĺ: "l", ŕ: "ř", ç: "c", ÿ: "ý",
  à: "á", â: "á", ã: "á", ä: "a", ą: "a", è: "é", ê: "ě", ë: "e", ę: "e", ì: "í", î: "í", ï: "i",
  ò: "ó", ô: "ó", õ: "ó", ö: "o", ő: "ó", ù: "ú", û: "ů", ü: "u", ű: "ů",
};
let slova: { zname: Set<string>; podle: Map<string, string> } | null = null;

function ceskaSlova() {
  if (slova || !katalog.length) return slova;
  const pocty = new Map<string, Map<string, number>>();
  for (const k of katalog) {
    for (const slovo of `${k.nazev} ${k.autor}`.toLocaleLowerCase("cs").match(/\p{L}{2,}/gu) ?? []) {
      const varianty = pocty.get(bezDiakritiky(slovo)) ?? new Map<string, number>();
      varianty.set(slovo, (varianty.get(slovo) ?? 0) + 1);
      pocty.set(bezDiakritiky(slovo), varianty);
    }
  }
  const podle = new Map([...pocty].map(([klic, v]) => [klic, [...v].sort((a, b) => b[1] - a[1])[0][0]]));
  slova = { zname: new Set([...pocty.values()].flatMap((v) => [...v.keys()])), podle };
  return slova;
}

function opravCestinu(text: string) {
  const t = text
    .replace(/([dt])[’'](?=\p{Ll})/gu, (_, p: string) => (p === "d" ? "ď" : "ť"))
    .replace(/\p{L}/gu, (z) => CIZI_ZNAKY[z] ?? CIZI_ZNAKY[z.toLowerCase()]?.toUpperCase() ?? z);
  const s = ceskaSlova();
  if (!s) return t;
  return t.replace(/\p{L}{2,}/gu, (slovo) => {
    const male = slovo.toLocaleLowerCase("cs");
    const ceske = s.zname.has(male) ? null : s.podle.get(bezDiakritiky(slovo));
    if (!ceske) return slovo;
    if (slovo === slovo.toLocaleUpperCase("cs")) return ceske.toLocaleUpperCase("cs");
    return slovo[0] === slovo[0].toLocaleUpperCase("cs") ? ceske[0].toLocaleUpperCase("cs") + ceske.slice(1) : ceske;
  });
}

/** Řádky textu seřazené podle velikosti písma – název bývá na obálce největší. */
async function prectiText(soubor: File) {
  // Rok vydání bývá na titulní straně jediný čtyřmístný letopočet; když je jich víc, rozhodne uživatel.
  const rokZTextu = (texty: string[]) => {
    const roky = new Set(texty.flatMap((t) => t.match(/(?<!\d)(1[5-9]\d\d|20[0-2]\d)(?!\d)/g) ?? []));
    return roky.size === 1 ? [...roky][0] : "";
  };
  const platno = await naPlatno(soubor, 1600, 1200);
  const { data, width, height } = platno.getContext("2d")!.getImageData(0, 0, platno.width, platno.height);
  uvolni(platno);
  const prectene = await ocrUloha({ sirka: width, vyska: height, data }, [data.buffer]);
  const rok = rokZTextu(prectene.filter((r) => r.jistota > 0.6).map((r) => r.text));
  const radky = prectene
    .map((r, poradi) => ({ text: vycisti(opravCestinu(r.text)), surovy: opravCestinu(r.text), vyska: r.vyska, jistota: r.jistota, poradi }))
    .filter((r) => r.text.length >= 2 && r.jistota > 0.6 && (r.text.match(/\p{L}/gu)?.length ?? 0) >= r.text.length * 0.5)
    .sort((a, b) => b.vyska - a.vyska);
  // Autor = řádek, který je jménem některého autora z katalogu (i „Čapek Karel“).
  const klic = (jmeno: string) => bezDiakritiky(jmeno).split(" ").sort().join(" ");
  const autori = new Map(katalog.flatMap((k) => k.autor.split(",")).map((a) => [klic(a), a.trim()] as const).filter(([a]) => a.includes(" ")));
  const radekAutora = radky.find((r) => autori.has(klic(r.text)));
  return { radky, rok, radekAutora, autor: radekAutora ? autori.get(klic(radekAutora.text))! : "" };
}

/* Řádky z OCR se do názvu i autora skládají za sebe, oddělené mezerou („Všechny cesty vedou do Santiaga“).
   Řádek, který už v poli je (i v názvu doplněném automaticky), se dalším klepnutím z pole odebere. */
type OcrPole = "nazev" | "autor";

/** Kde v poli je text řádku – celá slova, bez ohledu na velikost písmen. */
function najdi(hodnota: string, text: string) {
  const vzor = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${vzor}(?![\\p{L}\\p{N}])`, "iu").exec(hodnota);
}

function prepniRadek(klic: OcrPole, text: string) {
  const vstup = pole(klic);
  const nalez = najdi(vstup.value, text);
  vstup.value = (nalez ? vstup.value.slice(0, nalez.index) + vstup.value.slice(nalez.index + nalez[0].length) : `${vstup.value} ${text}`)
    .replace(/\s+/g, " ")
    .trim();
  oznacRadky();
  aktualizujUpozorneni();
  udajeZmeneny();
  navigator.vibrate?.(15);
}

/** Tlačítka řádků, které už v poli jsou, se zvýrazní. */
function oznacRadky() {
  for (const tl of $("#ocr-radky").querySelectorAll<HTMLButtonElement>("button")) {
    tl.setAttribute("aria-pressed", String(!!najdi(pole(tl.dataset.klic!).value, tl.dataset.text!)));
  }
}
pole("nazev").addEventListener("input", oznacRadky);
pole("autor").addEventListener("input", oznacRadky);

function ukazRadky(radky: { text: string }[]) {
  const kontejner = $("#ocr-radky");
  kontejner.replaceChildren(...radky.slice(0, 6).map((r) => {
    const radek = Object.assign(document.createElement("div"), { className: "ocr-radek" });
    const tlacitko = (popis: string, klic: OcrPole) => {
      const tl = Object.assign(document.createElement("button"), { type: "button", textContent: popis, onclick: () => prepniRadek(klic, r.text) });
      Object.assign(tl.dataset, { klic, text: r.text });
      return tl;
    };
    radek.append(Object.assign(document.createElement("span"), { textContent: r.text }), tlacitko("Název", "nazev"), tlacitko("Autor", "autor"));
    return radek;
  }));
  kontejner.hidden = !radky.length;
  oznacRadky();
}

// Modely (~25 MB, jen poprvé) se začnou stahovat už při klepnutí – než se vyfotí, bývají připravené.
function vyfotNazev() {
  if (!ocr) ocrUloha({ jenPriprav: true }).catch(() => {});
  $<HTMLInputElement>("#ocr-vstup").click();
}
$("#ocr-tl").addEventListener("click", vyfotNazev);

$<HTMLInputElement>("#ocr-vstup").addEventListener("change", async (e) => {
  const vstup = e.target as HTMLInputElement;
  const soubor = vstup.files?.[0];
  vstup.value = "";
  if (!soubor) return;
  const tl = $<HTMLButtonElement>("#ocr-tl");
  const stav = $("#ocr-stav");
  const kniha = upravovany;
  const plati = () => upravovany === kniha && formular.open; // mezitím se mohla otevřít další kniha
  tl.disabled = true;
  ocrPrubeh = (t) => plati() && (stav.textContent = t);
  ocrPrubeh("Připravuji čtení textu…");
  // Fotka pro OCR se jen přečte – obálka se fotí zvlášť tlačítkem „Vyfotit obálku“.
  try {
    const { radky, rok, radekAutora, autor } = await prectiText(soubor);
    if (!plati()) return;
    if (!radky.length) {
      stav.textContent = "Text se nepodařilo přečíst – zkuste ostřejší fotku zblízka";
      return;
    }
    // Název = největší text; když je na dvou řádcích stejně velkým písmem, spojí se v pořadí čtení.
    // Velká písmena se převádí až na celém názvu („BYLO NÁS“ + „PĚT“ → „Bylo nás pět“).
    const bezAutora = radky.length > 1 ? radky.filter((r) => r !== radekAutora) : radky;
    const nejvetsi = bezAutora[0].vyska;
    const nazev = vycisti(bezAutora.filter((r) => r.vyska >= nejvetsi * 0.7).sort((a, b) => a.poradi - b.poradi).slice(0, 3).map((r) => r.surovy).join(" "));
    // OCR občas ztratí háčky – když stejný název (bez diakritiky) je v katalogu, vezme se odtud přesně.
    pole("nazev").value = katalog.find((k) => k.text === bezDiakritiky(nazev))?.nazev ?? nazev;
    // Ručně vyplněný autor a rok se nepřepisují.
    if (autor && !pole("autor").value.trim()) pole("autor").value = autor;
    if (rok && !pole("rok").value.trim()) pole("rok").value = rok;
    aktualizujUpozorneni();
    ukazRadky(radky);
    udajeZmeneny(0);
    stav.textContent = "Hotovo – zkontrolujte název, autora a rok; řádky přidáte klepnutím";
    navigator.vibrate?.([30, 40, 30]);
  } catch {
    if (plati()) stav.textContent = "Čtení textu se nepovedlo – zkontrolujte připojení a zkuste znovu";
  } finally {
    if (plati()) tl.disabled = false;
  }
});

/* ---------- kamera a čtení čárových kódů ---------- */

type Detektor = { detect(zdroj: CanvasImageSource): Promise<{ rawValue: string }[]> };
let detektor: Promise<Detektor> | null = null;
let proud: MediaStream | null = null;
let bezi = false;

const FORMATY = ["ean_13", "ean_8", "upc_a", "upc_e"];

/** Chrome na Androidu čte kódy sám; jinde (iPhone) se načte ZXing ve WebAssembly z našeho webu. */
function nactiDetektor(): Promise<Detektor> {
  detektor ??= (async () => {
    const vestaveny = (globalThis as { BarcodeDetector?: { new (o: object): Detektor; getSupportedFormats(): Promise<string[]> } }).BarcodeDetector;
    if (vestaveny && (await vestaveny.getSupportedFormats()).includes("ean_13")) return new vestaveny({ formats: FORMATY });
    const { BarcodeDetector, prepareZXingModule } = await import("barcode-detector/ponyfill");
    prepareZXingModule({ overrides: { locateFile: (cesta: string, prefix: string) => (cesta.endsWith(".wasm") ? wasmUrl : prefix + cesta) } });
    return new BarcodeDetector({ formats: FORMATY as never });
  })();
  return detektor;
}

/**
 * Video přes celou obrazovku („cover“) – velikost počítá aplikace podle skutečného rozlišení kamery.
 * Safari na iPhonu jinak první snímky vykreslí malé uprostřed černé plochy a teprve pak je roztáhne.
 */
function velikostVidea() {
  const video = $<HTMLVideoElement>("#video");
  const { videoWidth: vw, videoHeight: vh } = video;
  if (!vw || !vh) return false;
  const k = Math.max(kamera.clientWidth / vw, kamera.clientHeight / vh);
  video.style.width = `${Math.ceil(vw * k)}px`;
  video.style.height = `${Math.ceil(vh * k)}px`;
  return true;
}
$<HTMLVideoElement>("#video").addEventListener("resize", velikostVidea); // kamera změnila rozlišení
addEventListener("resize", () => !kamera.hidden && velikostVidea());

/**
 * Počká, až kamera dává obraz a jeho rozlišení se ustálí (300 ms beze změny, nejdéle 2,5 s).
 * Telefony často začnou v malém rozlišení a hned ho přepnou – obraz by pak „poskočil“.
 */
function prvniSnimky(video: HTMLVideoElement) {
  return new Promise<void>((hotovo) => {
    const start = performance.now();
    let rozmer = "";
    let od = start;
    const kontrola = () => {
      const ted = performance.now();
      const novy = `${video.videoWidth}×${video.videoHeight}`;
      if (novy !== rozmer) [rozmer, od] = [novy, ted];
      const ustaleno = video.videoWidth > 0 && video.readyState >= 2 && ted - od >= 300;
      if (kamera.hidden || ustaleno || ted - start > 2500) return velikostVidea(), hotovo();
      requestAnimationFrame(kontrola);
    };
    requestAnimationFrame(kontrola);
  });
}

async function spustKameru() {
  // Dokud kamera nedává obraz, je vidět jen „Zapínám kameru…“ – rámeček a video se ukážou najednou.
  kamera.classList.add("startuje");
  kamera.hidden = false;
  vrstvaOtevrena();
  const ctecka = nactiDetektor(); // načítá se souběžně se startem kamery
  ctecka.catch(() => {});
  $("#kamera-napoveda").textContent = "Namiřte na čárový kód";
  const video = $<HTMLVideoElement>("#video");
  try {
    // Ostření se žádá rovnou při zapnutí – dodatečná změna nastavení kamery obraz na chvíli „cukne“.
    proud = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment", width: { ideal: 1920 }, height: { ideal: 1080 }, advanced: [{ focusMode: "continuous" } as MediaTrackConstraintSet] },
      audio: false,
    });
  } catch {
    zastavKameru();
    toast("Kamera není povolená – zadejte kód ručně");
    return otevriFormular({ typ: "kod" });
  }
  // Kamera se mezitím zavřela (Zpět, ×) – nenechat ji běžet skrytou.
  if (kamera.hidden) return proud.getTracks().forEach((t) => t.stop());
  video.srcObject = proud;
  const pripraveno = prvniSnimky(video);
  await video.play().catch(() => {});
  await pripraveno;
  if (kamera.hidden) return;
  kamera.classList.remove("startuje");
  const moznosti = (proud.getVideoTracks()[0].getCapabilities?.() ?? {}) as MediaTrackCapabilities & { torch?: boolean };
  const svetlo = $<HTMLButtonElement>("#kamera-svetlo");
  svetlo.hidden = !("torch" in moznosti);
  svetlo.setAttribute("aria-pressed", "false");

  const cteni = await ctecka;
  if (kamera.hidden) return; // zavřeno, než se čtečka načetla – nečíst na pozadí
  bezi = true;
  let posledni = "";
  let chyb = 0;
  for (let kolo = 0; bezi; kolo++) {
    // Střídavě celý snímek a výřez pod rámečkem (menší obrázek = rychlejší a jistější čtení malého kódu).
    const kody = await cteni.detect((kolo % 2 && vyrezRamecku(video)) || video).then(
      (k) => ((chyb = 0), k),
      () => (++chyb > 8 && ($("#kamera-napoveda").textContent = "Čtečka kódů nefunguje – zadejte kód ručně"), []),
    );
    const kod = kody[0]?.rawValue ?? "";
    // Kód musí přijít dvakrát – odfiltruje chybná čtení. Snímek bez kódu (rozmazaný, výřez) potvrzení
    // nemaže, jinak by malý kód na iPhonu, který se čte jen občas, nešel přečíst nikdy.
    if (kod && kod === posledni) {
      $(".ramecek").classList.add("nalezeno");
      pipni();
      // Stejná kniha znovu → v seznamu jen přibude kus. Hledá se ještě při otevřené kameře,
      // aby se formulář otevřel hned po jejím zavření.
      const [, stejna] = await Promise.all([
        new Promise((r) => setTimeout(r, 180)),
        vsechny().then((v) => v.find((s) => s.typ === "kod" && cislice(s.ean) === cislice(kod))),
      ]);
      if (!bezi) return; // mezitím zavřeno
      zastavKameru();
      return stejna
        ? otevriFormular({ ...stejna, kusu: stejna.kusu + 1 }, `Tuhle už v seznamu máte – přidán kus (teď ${stejna.kusu + 1} ks).`)
        : otevriFormular({ typ: "kod", ean: kod });
    }
    if (kod) posledni = kod;
    await new Promise((r) => setTimeout(r, 120));
  }
}

/** Část snímku pod rámečkem (s okrajem) – přepočet z obrazovky na pixely kamery (video je „cover“). */
const vyrezPlatno = document.createElement("canvas");
function vyrezRamecku(video: HTMLVideoElement) {
  const { videoWidth: vw, videoHeight: vh } = video;
  if (!vw || !vh) return null;
  const v = video.getBoundingClientRect();
  const r = $(".ramecek").getBoundingClientRect();
  const k = Math.max(v.width / vw, v.height / vh);
  const ox = v.left + (v.width - vw * k) / 2;
  const oy = v.top + (v.height - vh * k) / 2;
  const okraj = r.height * 0.4;
  const x = Math.max(0, (r.left - okraj - ox) / k);
  const y = Math.max(0, (r.top - okraj - oy) / k);
  const s = Math.min(vw - x, (r.width + 2 * okraj) / k);
  const h = Math.min(vh - y, (r.height + 2 * okraj) / k);
  if (s < 50 || h < 50) return null;
  vyrezPlatno.width = Math.round(s);
  vyrezPlatno.height = Math.round(h);
  vyrezPlatno.getContext("2d", { willReadFrequently: true })!.drawImage(video, x, y, s, h, 0, 0, vyrezPlatno.width, vyrezPlatno.height);
  return vyrezPlatno;
}

function zastavKameru() {
  bezi = false;
  proud?.getTracks().forEach((t) => t.stop());
  proud = null;
  // Při dalším zapnutí se nesmí na okamžik ukázat poslední snímek z minula.
  $<HTMLVideoElement>("#video").srcObject = null;
  kamera.classList.add("startuje");
  $(".ramecek").classList.remove("nalezeno");
  if (kamera.hidden) return;
  kamera.hidden = true;
  vrstvaZavrena();
}

$("#skenovat").addEventListener("click", spustKameru);
$("#bez-kodu").addEventListener("click", () => otevriFormular({ typ: "nazev" }));
$("#kamera-zavrit").addEventListener("click", zastavKameru);
$("#kamera-rucne").addEventListener("click", () => (zastavKameru(), otevriFormular({ typ: "kod" })));
$("#kamera-svetlo").addEventListener("click", async (e) => {
  const tl = e.currentTarget as HTMLButtonElement;
  const zapnout = tl.getAttribute("aria-pressed") !== "true";
  await proud?.getVideoTracks()[0].applyConstraints({ advanced: [{ torch: zapnout } as MediaTrackConstraintSet] }).catch(() => {});
  tl.setAttribute("aria-pressed", String(zapnout));
});

/* ---------- odeslání: ZIP ---------- */

$("#odeslat").addEventListener("click", async () => {
  const skeny = await vsechny();
  if (!skeny.length) return;
  const soubory: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {};
  const polozky = await Promise.all(skeny.map(async (s, i) => {
    let foto: string | null = null;
    if (s.foto) {
      foto = `fotky/${i + 1}.${s.foto.type === "image/webp" ? "webp" : "jpg"}`;
      soubory[foto] = [new Uint8Array(await s.foto.arrayBuffer()), { level: 0 }]; // fotky už jsou komprimované
    }
    const { foto: _, ...data } = s;
    return { ...data, foto };
  }));
  soubory["skeny.json"] = strToU8(JSON.stringify({ verze: 1, vytvoreno: new Date().toISOString(), polozky }, null, 1));

  const nazev = `skeny-${new Date().toISOString().slice(0, 16).replace(/[T:]/g, "-")}.zip`;
  const zip = new File([zipSync(soubory)], nazev, { type: "application/zip" });

  if (navigator.canShare?.({ files: [zip] })) {
    try {
      await navigator.share({ files: [zip], title: nazev });
    } catch {
      return; // uživatel sdílení zrušil
    }
  } else {
    Object.assign(document.createElement("a"), { href: URL.createObjectURL(zip), download: nazev }).click();
  }
  if (confirm(`Odesláno: ${knih(skeny.length)}.\n\nVymazat je z telefonu? (Zrušit = nechat, kdyby se přenos nepovedl.)`)) {
    await Promise.all(skeny.map((s) => smaz(s.id)));
    vykresli();
  }
});

/* ---------- start ---------- */

vykresli();
ukazRezim();
// Offline režim: service worker ukládá stránku a soubory pro práci bez signálu (včetně OCR po prvním použití).
navigator.serviceWorker?.register(document.body.dataset.sw!, { scope: document.body.dataset.scope }).catch(() => {});
