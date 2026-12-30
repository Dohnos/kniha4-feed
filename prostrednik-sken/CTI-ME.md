# Přihlášení do Kniha4U Sken a ceny z Trhu knih

Malý samostatný Worker na Cloudflare. Prostředníka `kniha4u-vydani` (hledání vydání) nijak nemění.

## Nasazení (jednou, na PC)

V této složce spusťte postupně:

```
npx wrangler@4 deploy
npx wrangler@4 secret put SKEN_JMENO
npx wrangler@4 secret put SKEN_HESLO
```

Poslední dva příkazy se zeptají na hodnotu – napište jméno a heslo, kterými se chcete v telefonu přihlašovat
(heslo aspoň 12 znaků). Uloží se zašifrovaně jen v Cloudflare, do kódu ani na GitHub se nedostanou.

## Zapnutí v aplikaci

Adresu, kterou vypíše první příkaz, zapište do `web.config.json` jako `"skenApi"`. Dokud je prázdná, aplikace
funguje bez přihlášení a bez cen z Trhu knih.

## Změna hesla

Znovu `npx wrangler@4 secret put SKEN_HESLO`. Všechny telefony se při dalším načítání cen odhlásí.
Knihy uložené v telefonu zůstanou.
