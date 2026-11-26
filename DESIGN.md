---
name: Inhuman Harness
description: Graphic Precision white-label UI system built from OKLCH light/dark planes, sharp geometry, and metric-coupled rhythm.
colors:
  lime-signal: "light-dark(oklch(0.88 0.2 125), oklch(0.84 0.2 125))"
  lime-signal-ink: "light-dark(oklch(0.21 0.005 286), oklch(0.21 0.005 286))"
  paper-canvas: "light-dark(oklch(0.985 0.003 286), oklch(0.175 0.005 286))"
  soft-wash: "light-dark(oklch(0.96 0.005 286), oklch(0.235 0.005 286))"
  elevated-sheet: "light-dark(oklch(1 0 0), oklch(0.28 0.005 286))"
  input-field: "light-dark(oklch(1 0 0), oklch(0.215 0.005 286))"
  hairline-divider: "light-dark(oklch(0.9 0.005 286), oklch(0.325 0.005 286))"
  control-edge: "light-dark(oklch(0.585 0.005 286), oklch(0.575 0.005 286))"
  carbon-ink: "light-dark(oklch(0.21 0.005 286), oklch(0.93 0.004 286))"
  slate-muted: "light-dark(oklch(0.44 0.005 286), oklch(0.76 0.005 286))"
  ash-subtle: "light-dark(oklch(0.505 0.005 286), oklch(0.68 0.005 286))"
  crimson-danger: "light-dark(oklch(0.515 0.2 27), oklch(0.72 0.16 25))"
  amber-warning: "light-dark(oklch(0.515 0.13 65), oklch(0.8 0.15 80))"
  emerald-success: "light-dark(oklch(0.495 0.13 152), oklch(0.76 0.15 152))"
  cobalt-working: "light-dark(oklch(0.515 0.15 255), oklch(0.74 0.13 250))"
typography:
  display:
    fontFamily: "\"Nunito Sans\", ui-sans-serif, sans-serif"
    fontSize: "1.75rem"
    fontWeight: 620
    lineHeight: 1.214
    letterSpacing: "-0.01em"
  headline:
    fontFamily: "\"Nunito Sans\", ui-sans-serif, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 620
    lineHeight: 1.3
    letterSpacing: "-0.01em"
  title:
    fontFamily: "\"Nunito Sans\", ui-sans-serif, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 620
    lineHeight: 1.333
  body:
    fontFamily: "\"Source Sans 3\", ui-sans-serif, sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "\"Source Sans 3\", ui-sans-serif, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.429
    letterSpacing: "0.04em"
  supporting:
    fontFamily: "\"Source Sans 3\", ui-sans-serif, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 400
    lineHeight: 1.385
    letterSpacing: "0.04em"
rounded:
  xs: "0px"
  sm: "0px"
  md: "0px"
  lg: "0px"
  pill: "9999px"
spacing:
  y-xs: "0.16lh"
  y-sm: "0.25lh"
  y-md: "0.55lh"
  y-lg: "0.9lh"
  x-xs: "0.6ch"
  x-sm: "1.1ch"
  x-md: "1.75ch"
  x-lg: "2.5ch"
  base: "0.25rem"
components:
  button-primary:
    backgroundColor: "{colors.lime-signal}"
    textColor: "{colors.lime-signal-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "0.16lh 1.1ch"
    height: "1.6lh"
  button-secondary:
    backgroundColor: "{colors.input-field}"
    textColor: "{colors.carbon-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "0.16lh 1.1ch"
    height: "1.6lh"
  input-field:
    backgroundColor: "{colors.input-field}"
    textColor: "{colors.carbon-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "0.16lh 1.1ch"
    height: "1.6lh"
  selection-row:
    backgroundColor: "{colors.soft-wash}"
    textColor: "{colors.carbon-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.xs}"
    padding: "0.5rem 0.75rem"
---

# Design System: Inhuman Harness

## Overview

**Creative North Star: "The Drafting Instrument"**

Inhuman Harness treats autonomous coding software like an engineer's drafting table: crisp hairline planes, perceptual neutral typography, tabular instrumentation, and calibrated lime commands paired with high-legibility dark and light surfaces. Decoration never competes with source code, execution diffs, or model reasoning traces.

Contextual styling flows orthogonally across four CSS `@scope` axes — surface, prominence, emphasis, and density — stopped cleanly at explicit DOM boundaries. Interactive components rely on native HTML primitives (`popover`, `<dialog>`), deterministic viewport positioning (with zero CSS Anchor Positioning for Safari 18.7 compatibility), and metric-relative sizing (`lh`, `ch`) so proportional scaling keeps controls aligned down to subpixel precision.

**Key Characteristics:**
- Perceptually uniform OKLCH surface hierarchy separating canvas, container wash, input field, and floating sheet planes in both light and dark modes.
- Zero default corner radius (`0px`) across cards, menus, and buttons so grid alignment stays sharp at 1x and Retina pixel ratios.
- Metric-coupled spacing and sizing (`0.16lh`, `1.1ch`, `1.6lh`) paired with accessible desktop (`24px` floor) and coarse-pointer (`48px` floor) touch targets.
- Orthogonally scoped surface, prominence, emphasis, and density tokens consumed directly in `@layer axes`, `@layer primitives`, and `@layer blocks`.

## Colors

The palette pairs near-neutral oklch hue 286 paper and charcoal surfaces with a single high-visibility lime signal action color and calibrated semantic states tested for WCAG AA/AAA compliance in both color schemes.

### Primary
- **Lime Signal** (`lime-signal` paired with `lime-signal-ink`): Reserved strictly for primary commands, active workspace accents, and intentional emphasis scopes (`≤ 10%` of any viewport).

### Neutral
- **Paper Canvas** (`paper-canvas`): Primary conversation tape, main workspace canvas, and drafting ground.
- **Soft Wash** (`soft-wash`): Secondary structural regions including the session sidebar rail, bottom project strip, navigation column, and static tiles.
- **Elevated Sheet** (`elevated-sheet`): Floating popovers, model switcher panels, dropdown menus, and modal dialogs.
- **Input Field** (`input-field`): Interactive form inputs, combo-boxes, and the composer drafting surface.
- **Carbon Ink / Slate Muted / Ash Subtle** (`carbon-ink`, `slate-muted`, `ash-subtle`): Three-tier text contrast hierarchy across every light and dark plane.
- **Hairline Divider / Control Edge** (`hairline-divider`, `control-edge`): Non-interactive section borders (`1px`) vs. interactive control boundaries meeting non-text contrast minimums against all surrounding planes.

### Semantic Status
- **Crimson / Amber / Emerald / Cobalt** (`crimson-danger`, `amber-warning`, `emerald-success`, `cobalt-working`): Restrained status inks, terminal ANSI registers, and diff line washes (`--added-line`, `--removed-line`).

**The Rare Signal Rule.** The lime signal accent marks primary confirmation actions and active context indicators only; status feedback uses dedicated semantic hues so operational alerts are never confused with brand chrome.

## Typography

**Display & Heading Font:** `Nunito Sans` with system `ui-sans-serif` fallback
**Body & Control Font:** `Source Sans 3` with `ui-sans-serif` fallback (rendered in `all-petite-caps` for compact `.label` chrome)
**Instrumentation & Code Font:** `Monaspace Krypton` with `ui-monospace` fallback (`tabular-nums`)

**Character:** Humanist structural headings pair with neutral proportional prose and geometric monospace code instrumentation; dark mode enables antialiased font smoothing to hold stem weight visually even across light-on-dark surfaces.

### Hierarchy
- **Display** (`620`, `28px / 1.75rem`, `34px / 2.125rem`, `-0.01em`): Workspace and modal page headers.
- **Headline** (`620`, `20px / 1.25rem`, `26px / 1.625rem`, `-0.01em`): Major section headings and settings panes.
- **Title** (`620`, `18px / 1.125rem`, `24px / 1.5rem`): Subheadings, large provider tiles, and inspector headers.
- **Body** (`400`, `16px / 1rem`, `24px / 1.5rem`): Transcript prose and long-form instructions aligned cleanly to the unified main column (`~120ch` monospace / `64rem` cap).
- **Label** (`400`, `14px / 0.875rem`, `20px / 1.25rem`, `+0.04em` when `.label`): Compact controls, buttons, inputs, menu options, and rail navigation (`13px / 18px` for micro annotations).

**The Honest Measure Rule.** All main-track blocks — prose, code blocks, diffs, and tables — share a single unified `--body-width` edge (`min(max(64rem, 120ch), ...)`) rather than fracturing column alignment across content types, while Markdown tables hold structured column floors (`12ch` header cap, `24ch` prose floor, `60ch` column ceiling) inside horizontally scrollable containers with `1% / 99%` scroll-shadow cues.

## Layout

Workspaces compose a full-height 3-column workspace (`100dvh`): a collapsible `18rem` left session rail (`SurfaceScope="soft"`), a wide main transcript track centered with symmetric `--gutter-width` (`3.5rem`) line/action gutters (`min(max(64rem, 120ch), ...)`), and a unified right auxiliary track (`>= 18rem`) housing progress marks, reasoning annotations, settled model spans, and active composer selectors without overlap (`solveLaneSlots`), alongside an optional contextual `18rem`–`36rem` inspector drawer (`@container preview-row`) and a `2.5rem` bottom/top project strip. Four independent `@scope` donut wrappers (`SurfaceScope`, `ProminenceScope`, `EmphasisScope`, `DensityScope`) adapt density (`compact` / `cozy` / `comfortable`) and surface contrast locally without cascading across `.surface-boundary`, `.prominence-boundary`, `.emphasis-boundary`, or `.density-boundary`.

## Elevation & Depth

Surfaces communicate hierarchy primarily through calibrated lightness steps (`paper-canvas` -> `soft-wash` -> `elevated-sheet`) and `1px` borders rather than heavy drop shadows. Drop shadow (`--overlay-shadow`) is reserved strictly for floating top-layer popovers and modal dialogs (`ProminenceScope="raised"`). Selected rows and active tabs replace `2px` outer borders on rounded corners with crisp logical inset markers (`inset 2px 0 0` or `inset -2px 0 0` in RTL) so corner geometry stays clean.

**The Stepped Plane Rule.** Resting cards and navigation panels stay flat and border-delimited; structural elevation shadow enters exclusively for top-layer overlays (`popover`, `<dialog>`).

## Shapes

All control radii default to `0px` (`--radius-xs` through `--radius-lg`), while pill tokens (`9999px`) stay available for white-label host overrides and circular indicators. Hairline borders use `1px solid` rules (`hairline-divider` for layout seams, `control-edge` for interactive fields and buttons), and keyboard focus renders an explicit `2px solid var(--focus)` outline offset by `2px` (or inset `-2px` inside tight clips).

## Components

### Buttons
- **Shape:** Sharp rectangular bounds (`0px`), switching to compact `content` styling for full cards or tiles.
- **Primary / Danger:** Lime signal fill with dark carbon ink (`button-primary`), or solid crimson fill; hovers blend `8%` dark/light pigment via `color-mix(in oklab, ...)` rather than flattening contrast.
- **Secondary / Ghost:** Crisp `1px` `control-edge` field buttons (`button-secondary`) or borderless ghost icon/row triggers resolving interactive hover through translucent ink washes; disabled controls drop to neutral `soft-wash` with `ash-subtle` ink.

### Chips & Attachment Tokens
- **Style:** Image draft chips pair bordered thumbnails with overlay dismiss buttons (`opacity` revealed on hover/focus and permanently visible at `48px` size on coarse pointers).
- **State:** `Token` and tag controls hold `1px` borders and apply `2px` inset selection bars (`data-[selected]`).

### Cards / Containers & Composer Pill
- **Corner Style & Background:** Flat neutral tiles on `soft-wash` with `hairline-divider` borders (`control-edge` on hover); interactive drafting field elevates slightly against the page via a full-contrast focus-within border (`carbon-ink`).
- **Composer Controls:** Keyboard- and touch-accessible `Add image` action in the left gutter balanced by `Send` / `Resume` / `Stop` actions in the right gutter.

### Inputs / Fields
- **Style:** Full-width `input-field` boxes (`min-height: 1.6lh`) scaled dynamically by ancestor `DensityScope` (`compact` / `cozy` / `comfortable`), bordered by `control-edge`.
- **Focus & Invalid:** High-contrast `2px` `var(--focus)` outline on keyboard focus; `crimson-danger` border on `aria-invalid` / `data-[invalid]`.

### Navigation, Popovers & Guarded Menus
- **Navigation:** Settings modal navigation (`11rem` sidebar collapsing cleanly below `40rem`) displays the persistent `Appearance` (`System` / `Light` / `Dark`) switcher anchored in the nav footer.
- **Model Picker:** Floating WAI-ARIA `listbox` with search combobox on desktop (`> 40rem`) converting cleanly into an inline `← All providers` drill-down view below `40rem`, guarded by two-step confirmation (`Delete` -> `Confirm delete` + `Cancel`) on destructive provider removal.
- **Tooltips & Hints:** `24px` (`48px` coarse-pointer pseudo hit-area) `?` explainer buttons support mouse hover, keyboard focus/`Escape`, and touch/pen tap toggles dismissed by outside `pointerdown`.

### Live Outcomes & Reduced Motion
- **Behavior:** Active tool invocations pair a spinning indicator (`role="status"` + `aria-label="in progress"`) with CSS-generated reduced-motion text (`"in progress"`), while swipe rows translate strictly on the compositor thread (`transform: translateX(...)`).

## Do's and Don'ts

### Do:
- **Do** declare colors as single-source OKLCH `light-dark(...)` pairs and test every new foreground/background combination in both schemes.
- **Do** size controls with metric units (`lh`, `ch`), consume `--axis-*` scope tokens, and meet `24px` desktop / `48px` (`3rem`) coarse-pointer hit-target minimums.
- **Do** support touch, mouse, and keyboard equally (visible attach actions, tap-toggle tooltips, two-step destructive confirmations, inline mobile drill-downs).
- **Do** express reduced-motion fallbacks gracefully per component without breaking essential indeterminate waiting cues (`in progress` labels).

### Don't:
- **Don't** use CSS Anchor Positioning (`anchor()`, `position-area`, `@position-try`) while Safari `< 26.5` remains in the baseline (`Safari >= 18.7`).
- **Don't** use heavy directional side borders (`border-l-2`, `border-b-2`) on rounded items when an inset `box-shadow` conveys active selection cleanly.
- **Don't** animate layout properties (`width`, `padding-inline`) in drag gestures or scan `*` across unbounded subtrees on hover.
- **Don't** inject global `* { animation-duration: 0.01ms !important }` CSS resets or duplicate `document.write` `<base>` hacks in HTML entrypoints.
