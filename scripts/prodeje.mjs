/**
 * Která naše kniha se prodala na Trhu knih nebo na Aukru. Společné pro sestavení webu (`odeber-prodane.mjs`)
 * a aplikaci v PC (`aplikace/lib/prodeje.mjs`), aby obě vybraly stejnou knihu.
 */

const normalizuj = (t) => String(t ?? "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** ISBN-10 a ISBN-13 téže knihy mají stejný klíč (stejné jako `klicKodu` v aplikace/lib/text.mjs). */
function klicKodu(t) {
  const kod = String(t ?? "").replace(/[^0-9Xx]/g, "").toUpperCase();
  if (/^978\d{10}$/.test(kod)) return kod.slice(3, 12);
  return /^\d{9}[\dX]$/.test(kod) ? kod.slice(0, 9) : kod;
}

const boxy = (t) => String(t ?? "").split(",").map((b) => b.replace(/[^A-Za-z0-9]/g, "").toUpperCase()).filter(Boolean);
const prijmeni = (t) => normalizuj(String(t ?? "").split(",")[0]).split(" ").at(-1);

/** Knihy, které prodeji odpovídají. `presne` = není o čem pochybovat (kromě víc stejných výtisků). */
function shody(p, knihy) {
  // E-shop a Aukro: ID knihy. U Aukra musí sedět i box nebo název (kód může přepsat člověk).
  if (p.knihaId) {
    const k = knihy.find((x) => x.id === p.knihaId);
    const sedi = k && (p.web || boxy(k.box).some((b) => boxy(String(p.box ?? "").replaceAll("-", ",")).includes(b)) || normalizuj(p.nazev).startsWith(normalizuj(k.nazev)));
    return sedi ? [k] : [];
  }
  // Trh knih, kniha bez ISBN: naše nabídka u tohohle vydání, která z něj zmizela.
  const zmizele = Array.isArray(p.zbyle) ? knihy.filter((k) => (k.tk ?? []).some(([vydani, cislo]) => vydani === p.vydani && !p.zbyle.includes(cislo))) : [];
  if (zmizele.length) return zmizele;
  // Kniha s ISBN.
  const kod = klicKodu(p.isbn);
  const sKodem = kod.length >= 8 ? knihy.filter((k) => klicKodu(k.isbn) === kod) : [];
  if (sKodem.length) return sKodem;
  // Zbývá název, autor a rok – jen u knih, které nemají jiné ISBN (to by bylo jiné vydání).
  const nazev = normalizuj(p.nazev);
  return knihy.filter((k) => {
    if (!nazev || normalizuj(k.nazev) !== nazev || (kod && klicKodu(k.isbn))) return false;
    const autor = [prijmeni(p.autor), prijmeni(k.autor)];
    const rok = [String(p.rok ?? ""), String(k.rok ?? "")];
    if ((autor[0] && autor[1] && autor[0] !== autor[1]) || (rok[0] && rok[1] && rok[0] !== rok[1])) return false;
    return Boolean((autor[0] && autor[1]) || (rok[0] && rok[1]));
  });
}

/**
 * Najde prodanou knihu. Knihy = [{ id, nazev, autor, rok, nakladatel, isbn, box, cena (na webu), tk: [[vydání, číslo nabídky], …] }].
 * Vrací { kniha, jiste, moznosti } nebo null. Když je stejných výtisků víc, vezme ten s cenou, za kterou se prodalo, pak nejnižší ID.
 */
export function najdiProdanou(p, knihy, priplatekFeed = 0) {
  const nalezene = shody(p, knihy);
  if (!nalezene.length) return null;
  const sediCena = (k) => (p.cena && k.cena + priplatekFeed === p.cena ? 0 : 1);
  const sediNakladatel = (k) => (p.nakladatel && normalizuj(k.nakladatel) === normalizuj(p.nakladatel) ? 0 : 1);
  const serazene = [...nalezene].sort((a, b) => sediCena(a) - sediCena(b) || sediNakladatel(a) - sediNakladatel(b) || a.id - b.id);
  return { kniha: serazene[0], jiste: nalezene.length === 1, moznosti: serazene.map((k) => k.id) };
}
