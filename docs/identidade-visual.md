# Identidade visual — Lembrador de Contas

Sistema único para a SPA React (`client/`), as páginas EJS legadas
(`src/views/` + `src/public/stylesheets/starter-template.css`) e os
ícones PWA. Antes da revisão, a SPA usava violeta, o legado usava azul
e os ícones eram pretos — agora tudo deriva do mesmo desenho.

## Marca

- **Símbolo:** recibo branco sobre um quadrado arredondado com gradiente
  violeta → fúcsia, com um selo verde de “pago” (check). O recibo
  remete às contas; o check, à baixa de pagamento.
- **Nome:** “Lembrador de Contas” — “Lembrador” em negrito (800) e
  “de Contas” em regular (400), Inter, tracking negativo.
- **Fontes oficiais:**
  - `src/public/brand/logo-mark.svg` — símbolo (favicon, navbar, login).
  - `src/public/brand/logo.svg` — símbolo + nome (uso horizontal).
  - `client/src/components/Brand.tsx` — `BrandMark` / `BrandLockup` na SPA.
  - PNGs (iOS/Android) e `favicon.ico` são gerados por
    `volumes/lembrador-contas/scripts/generate-brand-icons.py`
    (Pillow) a partir do mesmo desenho — **não edite os PNGs à mão**.

## Paleta

| Papel | Claro | Escuro |
|---|---|---|
| Marca (primária) | `#7C3AED` | `#8B5CF6` |
| Marca hover | `#6D28D9` | `#A78BFA` |
| Gradiente da marca | `#7C3AED → #C026D3` | igual |
| Fundo (tinta) | `#F6F7FB` | `#100E1A` |
| Superfície | `#FFFFFF` | `#12111C` |
| Superfície elevada | `#F0F2F8` | `#1A1828` |
| Texto | `#0F172A` | `#F8FAFC` |
| Texto secundário | `#64748B` | `#94A3B8` |
| Sucesso (pago) | `#059669` | `#10B981` |
| Alerta (pendente) | `#D97706` | `#F59E0B` |
| Perigo (erro) | `#E11D48` | `#F43F5E` |

Tokens: `--wallet-*` em `client/src/index.css` e `--accent`/`--bg-*`
em `starter-template.css` — sempre use os tokens, nunca hex azul
isolado. Avatares só usam gradientes da paleta
(`getAvatarGradient` em `client/src/lib/format.ts`).

## Tipografia e raios

- **Fonte:** Inter (400–900) em toda a aplicação.
- **Raios:** 10px (pequeno), 16px (padrão), 20px e 24px (grandes).
  Cards e botões da SPA usam `rounded-2xl`; no legado, `--radius`
  (12px) e `--radius-lg` (16px).
- **Tema:** padrão escuro (`#100E1A`), também no `theme-color`,
  no `app.webmanifest` e no cache do service worker (`v6`).

## Uso

- Cabeçalho/nav: `BrandMark` (SPA) ou `<img src="/brand/logo-mark.svg">`
  (EJS).
- Login: símbolo 56px + nome; botão com gradiente da marca.
- Não usar azul/índigo como marca, nem ícones pretos; não desenhar
  outra marca (usar o SVG ou o componente `Brand`).
