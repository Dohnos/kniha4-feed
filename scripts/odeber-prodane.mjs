/**
 * Před sestavením webu vynechá knihy, které se mezitím prodaly v e-shopu, na Trhu knih nebo na Aukru – z katalogu i z feedu.
 * Běží jen na GitHubu (web.yml); soubory v repozitáři se nemění, trvale knihy odepíše aplikace v PC.
 *
 *   node scripts/odeber-prodane.mjs             upraví knihy.json a feed, zapíše public/prodane.json
 *                                               (z něj bere knihy i tabulka balení – tabulka-baleni/Kod.gs)
 *   node scripts/odeber-prodane.mjs --zmena     jen zjistí, jestli je co měnit (prodeje.yml) → výstup „zmena=true/false“
 */

import fs from "node:fs";
import path from "node:path";
import { najdiProdanou } from "./prodeje.mjs";

const WEB = path.resolve(import.meta.dirname, "..");
const soubor = (...c) => path.join(WEB, ...c);
const config = JSON.parse(fs.readFileSync(soubor("web.config.json"), "utf8"));
const NA_WEBU = `${(config.site + config.base).replace(/\/+$/, "")}/prodane.json`;
const ADRESA = process.env.ADRESA_PRODEJU || config.prodeje;

async function nacti(adresa) {
  for (let pokus = 1; ; pokus++) {
    try {
      const o = await fetch(adresa, { signal: AbortSignal.timeout(20_000), cache: "no-store" });
      if (!o.ok) throw new Error(`${o.status}`);
      const { prodeje } = await o.json();
      if (!Array.isArray(prodeje)) throw new Error("neplatná odpověď");
      return prodeje;
    } catch (chyba) {
      if (pokus === 3) throw new Error(`${adresa}: ${chyba.message}`);
      await new Promise((r) => setTimeout(r, pokus * 3000));
    }
  }
}

if (process.argv.includes("--zmena")) {
  const prodeje = await nacti(ADRESA); // výpadek = červený běh, za hodinu se zkusí znovu
  const naWebu = await nacti(`${NA_WEBU}?${Date.now()}`).catch(() => []);
  const klice = (seznam) => seznam.map((p) => p.klic).sort().join();
  const zmena = klice(prodeje) !== klice(naWebu);
  console.log(`Prodejů ${prodeje.length}, na webu ${naWebu.length} → ${zmena ? "sestavit web" : "beze změny"}`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `zmena=${zmena}\n`);
  process.exit(0);
}

const minule = await nacti(NA_WEBU).catch(() => []);
let prodeje;
try {
  prodeje = await nacti(ADRESA);
} catch (chyba) {
  // Cloudflare neodpovídá → platí seznam z minulého sestavení, ať se prodané knihy na web nevrátí.
  console.log(`::warning::Seznam prodejů se nenačetl (${chyba.message}), beru minulý z webu`);
  prodeje = minule;
}

const dataKnih = soubor("src", "data", "knihy.json");
const data = JSON.parse(fs.readFileSync(dataKnih, "utf8"));
const hotove = new Set(data.prodeje ?? []); // tyhle už odepsala aplikace
const priplatek = config.ceny?.priplatekFeed ?? 0;
// Která kniha to byla: od aplikace, jinak z tohohle nebo minulého sestavení.
const zname = new Map(minule.map((p) => [p.klic, p.kniha]));
const pryc = new Set();
let odebrano = 0;

for (const p of prodeje) {
  p.kniha = data.prodane?.[p.klic] ?? zname.get(p.klic);
  if (hotove.has(p.klic)) continue;
  const nalez = najdiProdanou(p, data.knihy, priplatek);
  if (!nalez) {
    console.log(`– ${p.klic} „${p.nazev ?? `ID ${p.knihaId}`}“: na webu není`);
    continue;
  }
  const k = nalez.kniha;
  p.kniha = { id: k.id, nazev: k.nazev, box: k.box, obrazek: k.obrazek };
  k.kusu--;
  // Prodaná nabídka na Trhu knih už druhý prodej neurčí.
  if (p.vydani && k.tk) k.tk = k.tk.filter(([v, cislo]) => v !== p.vydani || p.zbyle?.includes(cislo));
  if (k.kusu <= 0) {
    pryc.add(k.id);
    data.knihy = data.knihy.filter((x) => x !== k);
  }
  odebrano++;
  console.log(`✔ ${p.klic} → ID ${k.id} „${k.nazev}“${nalez.jiste ? "" : ` (stejných výtisků ${nalez.moznosti.length})`}${k.kusu > 0 ? `, zbývá ${k.kusu} ks` : ""}`);
}

if (odebrano) {
  data.vygenerovano = new Date().toISOString();
  fs.writeFileSync(dataKnih, JSON.stringify(data));
  for (const nazev of ["zbozi.xml", "zbozitest.xml"]) {
    const cesta = soubor("public", nazev);
    let n = 0;
    const xml = fs.readFileSync(cesta, "utf8").replace(/ {2}<SHOPITEM>\n {4}<ITEM_ID>(\d+)(?:_[^<]*)?<\/ITEM_ID>[\s\S]*?<\/SHOPITEM>\n/g, (polozka, id) => (pryc.has(Number(id)) ? (n++, "") : polozka));
    // Kniha by zmizela z webu, ale ve feedu by zůstala – to se nesmí stát potichu.
    if (nazev === "zbozi.xml" && n !== pryc.size) throw new Error(`Ve feedu se našlo ${n} položek místo ${pryc.size}`);
    fs.writeFileSync(cesta, xml);
  }
}
fs.writeFileSync(soubor("public", "prodane.json"), JSON.stringify({ prodeje }));
console.log(`Hotovo: odebráno kusů ${odebrano}, z webu zmizelo knih ${pryc.size}, zůstává ${data.knihy.length}.`);
