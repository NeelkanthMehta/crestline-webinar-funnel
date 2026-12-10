# STYLE.md — Forever Living India Visual Restyle Guide

**Target Project:** `https://crestline-webinar-funnel.onrender.com` (*Rajiv's Forever* Webinar Funnel)  
**Design Reference:** `https://foreverliving.com/ind/en-us/home` (*Forever Living India*)  
**Scope:** Visual presentation only (CSS / theme tokens / component styling). Zero changes to DOM structure, layout, copy, or functionality.

---

## 1. Design Direction & Brand Character

Forever Living India's visual language pairs **editorial heritage** with **crisp, flat architectural structure**:

- **Brand Character:** Grounded, established, and wellness-forward. It avoids SaaS gradients, pill-shaped buttons, and soft drop shadows in favor of sharp `0px` corners, high-contrast black-on-light-gray surfaces, and a signature **Forever Gold** (`#F7D117`) brand band in the footer.
- **Visual Hierarchy:** High-contrast serif display typography for brand wordmarks and primary headings, paired with bold, uppercase, slightly tracked geometric sans-serif for navigation, eyebrows, and buttons.
- **Surface Philosophy:** Flat elevation (`box-shadow: none`) on a cool light-gray canvas (`#F4F4F4`), using crisp `1px` hairline dividers and `2px` solid black button borders to define boundaries.
- **Accent Discipline:** Botanical deep teal/olive tones and Forever Gold appear intentionally as accents rather than overwhelming form-heavy UI, keeping registration forms clean, legible, and trustworthy.

> **Note on Extracted Values:** Browser Developer Tools were restricted on the reference site during inspection. Exact hex codes, webfont pairings, and pixel dimensions below are faithful approximations derived from direct visual inspection of the live Forever Living India homepage, tuned to meet WCAG AA contrast on the target funnel.

---

## 2. Design Tokens

Drop these CSS custom properties into your root stylesheet (`:root` in `globals.css`, `index.css`, or your theme configuration).

```css
:root {
  /* ==========================================================================
     1. COLOR PALETTE
     ========================================================================== */
  /* Brand & Primary Actions */
  --color-brand-gold: #f7d117;          /* Forever Gold (footer band, key accents) */
  --color-brand-gold-hover: #e5bf0d;    /* Slightly deeper gold for interactive states */
  --color-brand-black: #111111;         /* Obsidian Black (primary buttons, borders, wordmark) */
  --color-brand-black-hover: #2b2b2b;   /* Charcoal hover state for solid black buttons */

  /* Botanical & Hero Secondary Accents (from Forever Living hero & nature imagery) */
  --color-accent-teal: #164e52;         /* Deep botanical teal (eyebrow / subtle highlights) */
  --color-accent-navy: #0f2936;         /* Deep hero navy */
  --color-accent-olive: #6b8e23;        /* Aloe olive-lime accent */
  --color-accent-sage: #8da48e;         /* Muted sage green */
  --gradient-hero-brand: linear-gradient(135deg, #0f2936 0%, #164e52 100%);

  /* Backgrounds & Surfaces */
  --color-bg-canvas: #f4f4f4;           /* Main page light neutral gray background */
  --color-bg-surface: #ffffff;          /* Card, form, and input crisp white surface */
  --color-bg-header: #f7f7f7;           /* Sticky header light neutral bar */
  --color-bg-subtle: #ebebeb;           /* Progress bar track & subtle hover fills */

  /* Text Hierarchy */
  --color-text-primary: #111111;        /* Headings, labels, wordmark, text on gold */
  --color-text-secondary: #3a3a3a;      /* Body paragraphs, subheadlines, list copy */
  --color-text-muted: #666666;          /* Placeholders, helper text, inactive steps, meta */
  --color-text-inverse: #ffffff;        /* Text on solid black buttons */

  /* Borders & Dividers */
  --color-border-hairline: #d9d9d9;     /* Header/footer seams, section dividers, card borders */
  --color-border-input: #bdbdbd;        /* Default form input border */
  --color-border-strong: #111111;       /* Outlined buttons, active focus borders */

  /* Semantic & Validation */
  --color-error: #b91c1c;               /* Required field asterisk (*) & validation errors */
  --color-focus-ring: #111111;          /* High-contrast keyboard focus outline */

  /* ==========================================================================
     2. TYPOGRAPHY
     ========================================================================== */
  /* Font Families (Closest web-safe / Google Fonts match to Forever Living India) */
  --font-display: 'Playfair Display', Georgia, 'Times New Roman', serif;
  --font-sans: 'Montserrat', 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  --font-mono: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;

  /* Type Scale */
  --text-h1-size: clamp(2rem, 3.2vw, 2.75rem); /* 32px–44px */
  --text-h1-line: 1.15;
  --text-h1-weight: 700;
  --text-h1-tracking: -0.01em;

  --text-h2-size: 1.5rem;               /* 24px (Card titles) */
  --text-h2-line: 1.25;
  --text-h2-weight: 700;

  --text-h3-size: 1.0625rem;            /* 17px (Learning points heading) */
  --text-h3-line: 1.35;
  --text-h3-weight: 700;

  --text-body-size: 1rem;               /* 16px */
  --text-body-line: 1.6;
  --text-body-weight: 400;

  --text-small-size: 0.875rem;          /* 14px (Form labels, helper text, footer) */
  --text-small-line: 1.5;

  --text-xs-size: 0.75rem;              /* 12px (Eyebrows, step counters, micro-footer) */
  --text-xs-line: 1.4;

  --text-nav-size: 0.8125rem;           /* 13px (Uppercase nav links) */
  --text-nav-weight: 700;
  --text-nav-tracking: 0.08em;

  --text-btn-size: 0.875rem;            /* 14px (Uppercase CTA buttons) */
  --text-btn-weight: 700;
  --text-btn-tracking: 0.1em;

  /* ==========================================================================
     3. SPACING & GRID RHYTHM
     ========================================================================== */
  --space-1: 0.25rem;   /* 4px */
  --space-2: 0.5rem;    /* 8px */
  --space-3: 0.75rem;   /* 12px */
  --space-4: 1rem;      /* 16px */
  --space-5: 1.25rem;   /* 20px */
  --space-6: 1.5rem;    /* 24px */
  --space-8: 2rem;      /* 32px */
  --space-10: 2.5rem;   /* 40px */
  --space-12: 3rem;     /* 48px */

  --container-max-width: 1200px;
  --section-padding-y: var(--space-12);
  --grid-gap-columns: var(--space-10);
  --card-padding: var(--space-8);
  --form-field-gap: var(--space-5);

  /* ==========================================================================
     4. BORDER RADII & SHADOWS
     ========================================================================== */
  --radius-none: 0px;                   /* Architectural sharp corners (buttons, cards, inputs) */
  --radius-pill: 9999px;                /* Reserved strictly for circular dots if present */

  --shadow-none: none;                  /* Flat design system — no drop shadows */
  --shadow-focus: 0 0 0 3px rgba(247, 209, 23, 0.45); /* Subtle gold halo + black border */

  /* ==========================================================================
     5. MOTION & TRANSITIONS
     ========================================================================== */
  --transition-fast: 150ms ease-in-out; /* Crisp, restrained state transitions */
}
```

### Google Fonts Import (Optional / Recommended)
If the target project loads fonts via `<head>` or CSS `@import`, load `Playfair Display` (600, 700) and `Montserrat` (400, 500, 600, 700):

```html
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link
  href="https://fonts.googleapis.com/css2?family=Montserrat:wght@400;500;600;700&family=Playfair+Display:wght@600;700&display=swap"
  rel="stylesheet"
/>
```

---

## 3. Component-Level Styling Rules

Apply these rules to the existing elements on `crestline-webinar-funnel.onrender.com` without modifying HTML structure, grid column ratios, or text content.

### Page Canvas & Typography Defaults
- `body`: Set `background-color: var(--color-bg-canvas)`, `color: var(--color-text-secondary)`, `font-family: var(--font-sans)`, `font-size: var(--text-body-size)`, `line-height: var(--text-body-line)`.
- Constrain readable prose paragraphs (`.subheadline`, learning point descriptions) to `max-width: 65ch`.

### Header & Navigation (`Funnel`, `Partner Links`, `Admin`)
- **Bar:** Sticky top header (`position: sticky; top: 0; z-index: 50;`), `background-color: var(--color-bg-header)`, `border-bottom: 1px solid var(--color-border-hairline)`, `box-shadow: var(--shadow-none)`.
- **Brand Wordmark (*"Rajiv's Forever"*):** `font-family: var(--font-display)`, `font-weight: 700`, `letter-spacing: 0.04em`, `color: var(--color-text-primary)`.
- **Nav Links:** `font-family: var(--font-sans)`, `font-size: var(--text-nav-size)`, `font-weight: var(--text-nav-weight)`, `text-transform: uppercase`, `letter-spacing: var(--text-nav-tracking)`, `color: var(--color-text-primary)`.
  - **Active (`Funnel`):** Solid `2px` bottom border in `var(--color-brand-black)` (or `var(--color-brand-gold)`), `padding-bottom: 4px`.
  - **Hover:** `color: var(--color-accent-teal)` with subtle bottom border.
  - **Focus-visible:** `outline: 2px solid var(--color-focus-ring); outline-offset: 3px;`.

### Left Column: Hero & Value Proposition
- **Eyebrow (`Free Live Training · 45 Minutes · Online Session`):** Replace the current bright emerald text with `font-family: var(--font-sans)`, `font-size: var(--text-xs-size)`, `font-weight: 700`, `text-transform: uppercase`, `letter-spacing: 0.1em`, `color: var(--color-accent-teal)`.
- **Hero Headline (`H1`):** `font-family: var(--font-display)`, `font-size: var(--text-h1-size)`, `font-weight: var(--text-h1-weight)`, `line-height: var(--text-h1-line)`, `letter-spacing: var(--text-h1-tracking)`, `color: var(--color-text-primary)`.
- **Horizontal Dividers:** `border: none; border-top: 1px solid var(--color-border-hairline);`.
- **Learning Points (`01.`, `02.`, `03.`):**
  - Section heading (`What you will learn in this session`): `font-family: var(--font-sans)`, `font-size: var(--text-h3-size)`, `font-weight: 700`, `color: var(--color-text-primary)`.
  - Numeric prefixes (`01.`, `02.`, `03.`): `font-family: var(--font-mono)`, `font-weight: 700`, `color: var(--color-accent-teal)` (or `var(--color-brand-black)` with a `var(--color-brand-gold)` left accent bar).
- **Bottom Meta Line (`Personal 1-on-1 meeting via Cal ID · Zero registration fee`):** `font-size: var(--text-small-size)`, `color: var(--color-text-muted)`.

### Right Column: Step Progress Card & Registration Form Card
- **Card Container (both cards):** `background-color: var(--color-bg-surface)`, `border: 1px solid var(--color-border-hairline)`, `border-radius: var(--radius-none)`, `box-shadow: var(--shadow-none)`, `padding: var(--card-padding)`.
- **Step Progress Bar:**
  - Track: `background-color: var(--color-bg-subtle)`, `border-radius: var(--radius-none)`, `height: 6px`.
  - Active Fill (~33%): `background-color: var(--color-brand-black)` (or `var(--color-brand-gold)` if paired with dark text).
  - Step Labels (`1. Details`, `2. Briefing Video`, `3. Reserve Seat`): `font-size: var(--text-xs-size)`, `text-transform: uppercase`, `letter-spacing: 0.06em`. Active step in `font-weight: 700; color: var(--color-text-primary);`; inactive steps in `color: var(--color-text-muted);`.
- **Form Card Heading (`Register for the Free Briefing`):** `font-family: var(--font-display)`, `font-size: var(--text-h2-size)`, `font-weight: var(--text-h2-weight)`, `color: var(--color-text-primary)`.
- **Form Inputs & Select (`Full Name`, `Age`, `Gender / Sex`, `City / Location`, `WhatsApp Phone Number`):**
  - Labels: `font-size: var(--text-small-size)`, `font-weight: 600`, `color: var(--color-text-primary)`. Required `*` in `var(--color-error)`.
  - Controls (`input`, `select`): `background-color: var(--color-bg-surface)`, `border: 1px solid var(--color-border-input)`, `border-radius: var(--radius-none)`, `padding: 0.75rem 0.875rem`, `font-family: var(--font-sans)`, `font-size: var(--text-body-size)`, `color: var(--color-text-primary)`, `transition: border-color var(--transition-fast), box-shadow var(--transition-fast)`.
  - Placeholder text: `color: var(--color-text-muted)`.
  - **Focus State:** `border-color: var(--color-border-strong); outline: none; box-shadow: var(--shadow-focus);`.
- **Card Micro-Footer (`Your information stays private...` / `Ref: DIRECT`):** Top border `1px solid var(--color-border-hairline)`, `font-size: var(--text-xs-size)`, `color: var(--color-text-muted)`. Set `Ref: DIRECT` in `font-family: var(--font-mono)`.

### Buttons (`Continue to Training Video` & Secondary Actions)
- **Primary Button (Solid Forever Black):**
  - Default: `background-color: var(--color-brand-black)`, `color: var(--color-text-inverse)`, `border: 2px solid var(--color-brand-black)`, `border-radius: var(--radius-none)`, `font-family: var(--font-sans)`, `font-size: var(--text-btn-size)`, `font-weight: var(--text-btn-weight)`, `text-transform: uppercase`, `letter-spacing: var(--text-btn-tracking)`, `padding: 0.9375rem 1.5rem`, `cursor: pointer`, `transition: background-color var(--transition-fast), color var(--transition-fast), border-color var(--transition-fast)`.
  - Hover: `background-color: var(--color-brand-gold)`, `border-color: var(--color-brand-gold)`, `color: var(--color-brand-black)` (or `background-color: var(--color-brand-black-hover)` if keeping monochrome).
  - Focus-visible: `outline: 2px solid var(--color-focus-ring); outline-offset: 2px;`.
- **Secondary / Outlined Button (if present on steps 2–3):**
  - Default: `background-color: transparent`, `color: var(--color-brand-black)`, `border: 2px solid var(--color-brand-black)`, `border-radius: var(--radius-none)`, `font-weight: 700`, `text-transform: uppercase`, `letter-spacing: var(--text-btn-tracking)`.
  - Hover: `background-color: var(--color-brand-black)`, `color: var(--color-text-inverse)`.

### Footer (`© 2026 Rajiv's Forever...` & Links)
- **Signature Forever Gold Band:** `background-color: var(--color-brand-gold)`, `color: var(--color-text-primary)`, `border-top: none`, `padding: var(--space-8) 0`.
- **Links (`Prospect Funnel`, `Downline Link Generator`, `Campaign Analytics`):** `font-family: var(--font-sans)`, `font-size: var(--text-small-size)`, `font-weight: 700`, `color: var(--color-text-primary)`, `text-decoration: none`.
  - Hover: `text-decoration: underline; text-underline-offset: 4px;`.
  - Focus-visible: `outline: 2px solid var(--color-brand-black); outline-offset: 2px;`.

---

## 4. Strict Implementation Constraints

1. **Zero Structural or Copy Changes:** Do **not** add, remove, reorder, or rewrite any headings, paragraphs, form fields, placeholders, step labels, navigation items, or footer links. Preserve the existing two-column asymmetric grid and mobile stacking behavior.
2. **Presentation-Only Edits:** Restrict edits to CSS stylesheets, CSS variables, Tailwind classes, or theme configuration files.
3. **Accessibility (WCAG AA+):**
   - Maintain at least `4.5:1` contrast for all body/label text and `3:1` for large headings and UI borders. (Black `#111111` on Forever Gold `#F7D117` yields >12:1 contrast; white `#FFFFFF` on `#111111` yields >18:1.)
   - Never remove `outline` on `:focus-visible` without providing an equally visible focus indicator.
   - Keep form `<label>` associations, `required` attributes, and readable line lengths (`<= 65ch`) intact.

---

## 5. Verification Checklist

- [ ] All `:root` design tokens (colors, fonts, scale, radii, flat shadows) are defined and referenced consistently.
- [ ] All buttons, cards, progress bars, and form inputs use sharp `0px` corners (`border-radius: 0px`) and flat elevation (`box-shadow: none`).
- [ ] Headings (`H1`, `H2`, brand wordmark) use the Display Serif (`--font-display`), while nav links, eyebrows, and buttons use uppercase tracked Sans-Serif (`--font-sans`).
- [ ] The primary CTA (`Continue to Training Video`) is solid black with uppercase white text and high-contrast hover/focus states.
- [ ] The footer uses the full-bleed Forever Gold (`#F7D117`) background with bold black links.
- [ ] Every section, text string, form field, and layout proportion matches the original site identically.
- [ ] Keyboard tabbing shows crisp, visible focus rings on all links, inputs, `<select>`, and buttons, and all text passes WCAG AA contrast.
