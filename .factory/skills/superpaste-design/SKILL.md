---
name: superpaste-design
description: Design, build, and audit SuperPaste web pages and macOS UI using DESIGN.md tokens, anti-slop guardrails, states/accessibility checklists, and a 7-point review rubric. Use when creating, updating, or reviewing UI in website/ or SuperPaste/Sources/Views/.
---

# SuperPaste Design Workflow

Ground every UI change or review in the repository's `DESIGN.md`. Never invent colors, fonts, or radii that contradict `DESIGN.md`.

## 1. Anti-Slop Guardrails (Before Writing UI)

Reject these default AI patterns unless explicitly requested:

- **Accent discipline:** `#0071e3` (`--blue`) is the only chromatic action color. `--green` (`#30d158`) and `--amber` (`#ff9f0a`) are semantic status only. Never introduce a second brand accent or purple-pink gradients.
- **Container depth:** Maximum 2 nested levels (`section > card`). Separate content with tonal shifts or `1px solid var(--border)`, never nested card-on-card wrappers.
- **Status indicators:** No decorative animated dots, blinking lights, or "live" badges. Motion only communicates real active work or state change.
- **Typography:** Keep `-apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif` (native macOS identity) and `'SF Mono', ui-monospace, Menlo, monospace`. Do not load Inter, Roboto, or extra display fonts.
- **Icons:** Use typographic glyphs (`⌥V`, `✓`, `✕`) on web and SF Symbols in SwiftUI. Do not add third-party icon packs.
- **Copy:** Product-specific and plain-spoken. Avoid generic CTA pairs ("Get Started" / "Learn More"), hype adjectives, or "Built for teams" filler.
- **Reduced motion:** Always pair animations/transitions with `@media (prefers-reduced-motion: reduce)` on web and `accessibilityReduceMotion` in SwiftUI.

When drafting a new page, state an explicit `REFUSE` line (what you will omit) and lock tokens before writing markup.

## 2. Required States & Accessibility Checklist

Every interactive surface must handle and verify:

| Check | Requirement |
|---|---|
| Default / Empty | Realistic content or guided empty state (no lorem ipsum) |
| Loading / Busy | Disabled submit trigger + clear status text; no layout jump |
| Error / Offline | Inline recovery message (`aria-live="polite"` or `role="alert"`), preserving user input |
| Keyboard & Focus | Tab-reachable controls, visible `:focus-visible` ring (`2px solid #79baff`, `5px` offset), skip link on multi-link pages |
| Contrast (WCAG AA) | Body text >= `4.5:1`, large text (`>= 24px` or `18.66px bold`) & UI borders/controls >= `3.0:1` |
| Touch / Target Size | Interactive targets at least `40–44px` tall on mobile; `16px` input font to prevent zoom |
| Native macOS (`SwiftUI`) | Respect `accessibilityReduceMotion`, `accessibilityReduceTransparency`, `colorSchemeContrast`, and VoiceOver labels |

## 3. Second-Pass Critique (Before Presenting New or Redesigned UI)

After completing a draft, run one deliberate de-genericizing pass:
1. Identify **3 specific elements** that feel like default SaaS template boilerplate.
2. Propose and implement concrete replacements rooted in SuperPaste's actual product (active-window capture, `⌥V` keycap, single-step paste, native macOS honesty).
3. Express every revision in **exact tokens and units** (e.g., `Change --text-3 from rgba(245,245,247,0.35) to #929eaf`, not "make muted text clearer").

## 4. Seven-Point Design Audit Rubric

When asked to review or audit a page, inspect both source and rendered output (desktop `1440×900` and mobile `390×844` via `agent-browser` when available). Score each category `0–10` and cite verified selectors, line numbers, or measured contrast ratios:

1. **Hierarchy** — type scale, visual weight, scan path, heading balance.
2. **Spacing** — vertical rhythm, padding consistency, alignment, breathing room.
3. **Color** — `DESIGN.md` token alignment, contrast ratios (WCAG AA), accent discipline.
4. **Accessibility** — focus rings, landmarks, ARIA live regions, label associations, target sizes.
5. **AI-Slop Patterns** — container nesting, decorative dots/gradients, generic CTAs, icon/font drift.
6. **Motion** — purposeful transitions, `prefers-reduced-motion` parity, no jarring jumps.
7. **Copy** — tone consistency, factual accuracy against the current product, CTA clarity, error voice.

For each category output:
- **Score (0–10)**
- **Top verified issues** (selector + file/line or measured value)
- **Concrete fix** (exact CSS snippet or copy rewrite)
- **Priority** (`P0` / `P1` / `P2`)

End with a **Punch List ordered by Impact × Effort**. Never recommend fixes you cannot verify from source or rendered output.

## 5. Final Self-Audit (Pass/Fail Before Done)

- Any color outside `DESIGN.md` `:root` tokens? (FAIL)
- Any text below `4.5:1` contrast (`3:1` for large text)? (FAIL)
- Any interactive element missing `:focus-visible`? (FAIL)
- Container nesting deeper than 2 levels? (FAIL)
- Any animation/smooth-scroll missing a `prefers-reduced-motion` override? (FAIL)
- Any product claim contradicting `README.md` or app behavior? (FAIL)

Fix every FAIL before reporting completion.
