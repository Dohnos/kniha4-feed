# Úkol pro program na PC: poznat stejnou knihu podle ISBN-10 i ISBN-13

**Stav: čeká na kontrolu na PC.** V telefonu (`/sken/`) už je to opravené. Až bude hotovo i na PC, tento soubor smažte.

## O co jde

Stejná kniha může mít ISBN zapsané dvěma způsoby:

| Kde | ISBN |
|---|---|
| v nabídce (katalog) | `8086128628` (10 znaků) |
| z čárového kódu (telefon) | `9788086128627` (13 číslic) |

Při prostém porovnání čísel to vypadá jako dvě různé knihy. V nabídce je přes 2 000 knih s ISBN-10, telefon
ale v `skeny.json` (pole `ean`) posílá to, co přečetla kamera, tedy ISBN-13. Telefon uživateli slibuje
„PC nabídne přidat kus“ – to platí, jen když PC obě podoby pozná.

## Co udělat

1. Nejdřív ověřit, jestli to program už neumí: naimportovat sken s `ean` `9788086128627`. Má nabídnout přidání
   kusu ke knize „Nebezpečné vztahy“ (Heather Graham, 1999), ne založit novou.
2. Pokud ne, všude, kde se hledá kniha podle ISBN/EAN (import skenů, kontrola duplicit, hledání), porovnávat
   společný klíč místo celého čísla:

```js
function klicKodu(text) {
  const kod = String(text ?? "").replace(/[^0-9Xx]/g, "").toUpperCase();
  if (/^978\d{10}$/.test(kod)) return kod.slice(3, 12); // ISBN-13
  if (/^\d{9}[\dX]$/.test(kod)) return kod.slice(0, 9); // ISBN-10
  return kod; // 979… a jiné kódy nemají desetimístnou podobu
}
```

   Prázdný klíč se nesmí porovnávat – knihy bez ISBN by se jinak všechny shodovaly.
3. Uložená ISBN v databázi nepřepisovat, měnit jen porovnávání.

## Kontrola

| Sken | V nabídce | Výsledek |
|---|---|---|
| `9788086128627` | `8086128628` | stejná kniha |
| `9788086128627` | `80-86128-62-8` | stejná kniha |
| `9788086128627` | `9788086128627` | stejná kniha |
| `9788024925868` | `8086128628` | jiná kniha |
| `9788086128627` | *(prázdné)* | jiná kniha |

Stejná funkce v telefonu: `klicKodu` v `src/scripts/sken.ts`.
