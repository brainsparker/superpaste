# SuperPaste Design System (`DESIGN.md`)

Source of truth for SuperPaste's visual language across `website/` and native macOS views in `SuperPaste/Sources/Views/`. Every value below is verified from the codebase.

## 1. Visual Theme & Atmosphere

Quiet, dark-first macOS utility aesthetic. The web experience pairs a deep slate-black canvas (`#080a0e`) with Apple system blue (`#0071e3`), crisp hairline borders, and tactile macOS cues (the `⌥V` keycap motif and traffic-light window chrome). The native macOS app follows standard SwiftUI/AppKit system chrome (`windowBackgroundColor`, SF Symbols, `.borderedProminent`) so settings and onboarding feel built into macOS; only the floating status HUD uses a dark translucent glass surface. Tone is matter-of-fact, direct, and hype-free.

## 2. Color Palette & Roles

Canonical web tokens (shared across all pages in `website/`):

```css
:root {
  --bg: #080a0e;                    /* Page canvas */
  --surface: #0d1118;               /* Recessed container / notice */
  --surface-2: #111720;             /* Elevated card / window surface */
  --border: rgba(255,255,255,0.08); /* Hairline structural divider */
  --text: #f5f5f7;                  /* Primary text (18.2:1 on --bg) */
  --text-2: #aeb8c7;                /* Secondary body text (9.9:1 on --bg) */
  --text-3: #929eaf;                /* Captions, metadata (7.3:1 on --bg) */
  --blue: #0071e3;                  /* Primary button fill (#fff text: 4.7:1) */
  --blue-text: #4da3ff;             /* Accessible blue for labels/eyebrows (7.6:1 on --bg) */
  --blue-hover: #0077ed;            /* Primary button hover */
  --blue-glow: rgba(0,113,227,0.25);/* Subtle button/keycap glow */
  --green: #30d158;                 /* Success / confirmation / toggle */
  --amber: #ff9f0a;                 /* Validation warning / error text */
}
```

Focus ring: `#79baff` (`2px solid`, `5px` offset).
Native floating HUD accents (`HUDContentView.swift`): working `#6e5cff` → `#2bb8ff`, ready `#29cc7a` → `#59ebad`, error `#ff7347` → `#ffab4d`.

## 3. Typography Rules

- **Primary UI & Display:** `-apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif` (native SF Pro on macOS; intentional macOS identity — do not replace with Inter or Roboto).
- **Monospace (terminal, links, key glyphs):** `'SF Mono', ui-monospace, Menlo, monospace`.
- **Scale & Rhythm:**
  - Hero `h1`: `clamp(44px, 5vw, 68px)`, weight `700`, tracking `-0.04em`, line-height `1.05`.
  - Section `h2`: `clamp(30px, 3.6vw, 44px)`, weight `700`, tracking `-0.03em`, line-height `1.1`.
  - Card `h3`: `19px` (`16px`–`17px` in compact grids), weight `600`, tracking `-0.02em`.
  - Body: `17px / 1.6` base; card/list copy `15px`; helper/caption `12px`–`13px`.
  - Eyebrow / section label: `12px`–`13px`, weight `500`–`600`, uppercase, tracking `0.06em`–`0.08em`.
- Use `text-wrap: balance` on `h1, h2, h3` and `-webkit-font-smoothing: antialiased` on `body`.

## 4. Component Stylings

- **Buttons:** Pill geometry (`border-radius: 980px`) for marketing CTAs (`padding: 10px 22px`, large `16px 36px`); tool-page form buttons (`smart-share.html`) use `10px` radius (`12px 22px`). Primary uses `--blue` with `#fff` text; ghost uses `rgba(255,255,255,0.08)` with `1px solid var(--border)`.
- **Cards:** `--surface-2`, `1px solid var(--border)`, `border-radius: 16px` (`24px` for focal pricing/download panels), `24px`–`32px` padding.
- **Keycap (`⌥V`):** `1px` border with thicker `2px`–`3px` bottom lip (`border-radius: 6px`–`8px`), compressing `translateY(2px)` on hover/press.
- **Inputs (`smart-share.html`):** Full-width, `--bg` fill, `1px solid var(--border)`, `10px` radius, `12px 14px` padding, `16px` font size (prevents iOS zoom).
- **Navigation:** Fixed `60px` bar, `rgba(8,10,14,0.88)` + `backdrop-filter: blur(20px)`, hairline bottom border.
- **Accordions:** Native `<details>`/`<summary>` with `+` rotating `45deg` when open.

## 5. Layout Principles

- **Max widths:** Hero `1200px` (`1fr / 1.08fr` split), marketing sections `1100px`, prose & tool pages (`privacy`, `terms`, `share`, `smart-share`) `720px`–`800px`.
- **Spacing scale:** `4 / 8 / 12 / 16 / 20 / 24 / 32 / 40 / 56 / 80px`.
- **Section rhythm:** `80px 32px` desktop padding, `56px 24px` mobile, separated by `1px solid var(--border)` rules (`.full-divider` max-width `1036px`).
- **Anchor offset:** `scroll-margin-top: 80px` on sections to clear the fixed `60px` nav.
- **Native windows:** Fixed `400pt` width for `WelcomeView` / `ReadyView`, `650×500pt` split view for `SettingsView` (`160pt` sidebar), `292pt` width for floating HUD.

## 6. Depth & Elevation

- **Border-first hierarchy:** Separate surfaces with tonal steps (`--bg` → `--surface` → `--surface-2`) and `1px solid var(--border)`, not drop shadows.
- **Shadows (focal only):** Demo window (`0 24px 80px rgba(0,0,0,0.55)`), pricing card hover glow (`0 12px 48px rgba(0,113,227,0.12)`), and native floating HUD (`radius: 18` accent tint + `radius: 12` black).
- **Ambient glow:** One subtle radial blue wash (`rgba(0,113,227,0.12)`) behind the hero and the `#download` card; nowhere else.

## 7. Do's and Don'ts

- **Do:** Keep `#0071e3` as the single chromatic action color (`--green` and `--amber` are semantic status only).
- **Do:** Keep container nesting to at most 2 levels (`section > card`, not card inside card inside pill).
- **Do:** Respect `prefers-reduced-motion: reduce` on web and `accessibilityReduceMotion`, `accessibilityReduceTransparency`, and `colorSchemeContrast` in SwiftUI.
- **Do:** Write concrete, product-specific microcopy ("Press Option V. Text appears.", "Create share link").
- **Don't:** Add decorative pulsing status dots, purple-pink gradients, frosted glass stacks, or generic SaaS testimonials/logo walls.
- **Don't:** Introduce third-party web fonts (Inter, Roboto) or mix multiple icon families (use typographic glyphs on web, SF Symbols in macOS).
- **Don't:** Leave secondary web pages on pure `#000` or low-contrast `rgba(245,245,247,0.35)` text.

## 8. Responsive Behavior

- **`<= 1000px`:** Tighten hero gap (`28px`), nav link gap (`18px`), and pricing layout gap (`32px`).
- **`<= 768px`:**
  - Nav collapses `.nav-links` (logo + primary CTA remain); horizontal padding drops to `20px`.
  - All multi-column grids (`.hero`, `.steps`, `.usecase-grid`, `.privacy-grid`, `.setup-grid`, `.oss-grid`, `.pricing-layout`) stack to `1fr`.
  - Hero centers copy and action buttons; privacy `.flow` switches arrows from horizontal to vertical (`2px × 24px`).
  - Footer stacks vertically with centered links.

## 9. Agent Prompt Guide

When editing `website/` or `SuperPaste/Sources/Views/`:
1. Read `DESIGN.md` first and reuse the exact tokens in Section 2; do not invent new hex values or radii.
2. Specify visual adjustments in concrete units (e.g., `padding: 24px`, `--text-2: #aeb8c7`, `4.5:1` contrast) rather than adjectives.
3. Always implement and check empty, loading, error, disabled, and `:focus-visible` states on interactive controls.
4. Keep secondary HTML pages in sync with `index.html`'s `:root`, `:focus-visible`, `.skip-link`, and `.nav-logo::before` keycap.
5. Before finishing any UI change, audit against Section 7 and verify rendered layout + contrast in a real browser.
