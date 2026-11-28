/**
 * Malý filtr u autora a nakladatelství (components/FiltrSkupiny.astro): cena + doba vydání.
 * Stav je v adrese (?cena=…&rok=…). Počty u čipů ukazují, kolik knih zbude při kombinaci s druhou řadou.
 */
import { nactiRejstrik, type Polozka } from "./rejstrik";
import { karta } from "./karta";

const RADY = ["cena", "rok"] as const;
type Rada = (typeof RADY)[number];
const cislo = (n: number) => new Intl.NumberFormat("cs-CZ").format(n);
const pocet = (n: number) => `${cislo(n)} ${n === 1 ? "kniha" : n >= 2 && n <= 4 ? "knihy" : "knih"}`;

for (const koren of document.querySelectorAll<HTMLElement>("[data-mini-filtr]")) {
  // [id, slug ceny, slug období] – pořadí jako ve výpisu
  const polozky: { id: number; cena: string; rok: string }[] = JSON.parse(koren.dataset.polozky!).map(([id, cena, rok]: [number, string, string]) => ({ id, cena, rok }));
  const staticky = document.querySelector<HTMLElement>(koren.dataset.staticky!);
  const vysledky = document.querySelector<HTMLElement>("[data-mini-vysledky]")!;
  const souhrn = koren.querySelector<HTMLElement>("[data-souhrn]")!;
  const adresa = new URL(location.href);
  const stav: Record<Rada, string> = { cena: adresa.searchParams.get("cena") ?? "", rok: adresa.searchParams.get("rok") ?? "" };
  // Karty, které už na stránce jsou (stačí je zkopírovat); ostatní se složí z rejstříku.
  const naStrance = new Map([...(staticky?.querySelectorAll<HTMLElement>(".karta[data-id]") ?? [])].map((k) => [Number(k.dataset.id), k]));
  let poradi = 0; // pozdější kliknutí přebije pomalejší načítání

  const rada = (r: Rada) => koren.querySelector<HTMLElement>(`[data-skupina="${r}"]`);
  const sedi = (p: (typeof polozky)[number], vynech?: Rada) => RADY.every((r) => r === vynech || !stav[r] || p[r] === stav[r]);

  async function aktualizuj() {
    // čipy: vybraný + počty s ohledem na druhou řadu
    for (const r of RADY) {
      rada(r)?.querySelectorAll("button").forEach((tl) => {
        tl.setAttribute("aria-pressed", String(tl.value === stav[r]));
        if (!tl.value) return;
        const n = polozky.filter((p) => p[r] === tl.value && sedi(p, r)).length;
        tl.querySelector("[data-pocet]")!.textContent = cislo(n);
        tl.disabled = n === 0 && tl.value !== stav[r];
      });
    }
    const aktivni = RADY.some((r) => stav[r]);
    const vybrane = polozky.filter((p) => sedi(p));
    souhrn.hidden = !aktivni;
    souhrn.querySelector("[data-vysledek]")!.textContent = pocet(vybrane.length);
    if (staticky) staticky.hidden = aktivni;
    vysledky.hidden = !aktivni;
    const moje = ++poradi;
    if (!aktivni) return vysledky.replaceChildren();

    let rejstrik = new Map<number, Polozka>();
    if (vybrane.some((p) => !naStrance.has(p.id))) {
      vysledky.setAttribute("aria-busy", "true");
      try {
        rejstrik = new Map((await nactiRejstrik(koren.dataset.zdroj!)).map((p) => [p.id, p]));
      } catch {
        souhrn.querySelector("[data-vysledek]")!.textContent = "Knihy se nepodařilo načíst – zkuste to znovu.";
      }
      vysledky.removeAttribute("aria-busy");
      if (moje !== poradi) return;
    }
    vysledky.replaceChildren(
      ...vybrane.flatMap((p) => {
        const el = naStrance.get(p.id);
        if (el) return [el.cloneNode(true) as HTMLElement];
        const polozka = rejstrik.get(p.id);
        return polozka ? [karta(polozka, koren.dataset.odkaz!)] : [];
      })
    );
  }

  function zapisAdresu() {
    const url = new URL(location.href);
    for (const r of RADY) stav[r] ? url.searchParams.set(r, stav[r]) : url.searchParams.delete(r);
    history.replaceState(history.state, "", url);
  }

  koren.addEventListener("click", (e) => {
    const tl = (e.target as HTMLElement).closest("button");
    if (!tl) return;
    if (tl.matches("[data-zrusit]")) RADY.forEach((r) => (stav[r] = ""));
    else {
      const r = tl.closest<HTMLElement>("[data-skupina]")?.dataset.skupina as Rada | undefined;
      if (!r) return;
      stav[r] = stav[r] === tl.value ? "" : tl.value; // druhé kliknutí výběr zruší
    }
    zapisAdresu();
    aktualizuj();
  });

  // neplatná hodnota v adrese (čip na stránce není) se zahodí
  for (const r of RADY) if (stav[r] && !rada(r)?.querySelector(`button[value="${CSS.escape(stav[r])}"]`)) stav[r] = "";
  if (RADY.some((r) => stav[r])) aktualizuj();
}
