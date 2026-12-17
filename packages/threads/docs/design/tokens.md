# Threads design tokens

XTRM-1210 foundation, based on `a72aa4b4`. The current values below describe `src/styles.css` and its consumers. The adoption targets describe the component rules to implement in the migration batches.

Composition comes from the included [Mercury Library Design System](../../library-design-system-example.zip), especially `tokens.json`, `tokens.css`, `components/bundle.css` and the AppShell, Sidebar, TopBar, IconButton, Chips, Menus, and SearchBar component guides. Threads carries those roles across its existing visual settings. `src/styles.css` defines the CSS values, and `src/lib/palette.ts` and `src/shell/layout.ts` define the persisted choices and layout limits.

## Colour cascade

`data-theme` resolves to light or dark. `data-palette` selects the chat planes, `data-sidebar` selects the sidebar plane and its selected row, and `data-text="soft"` applies a dark-only text layer. The five presets set these switches together, and users can also pick them independently. Console uses its own chat plane assignments in both themes. Desktop uses Threads light and supplies its own dark plane values. The Console and Desktop choices use the same component geometry and state recipes as Threads.

The table gives base Threads values. An alias in a value column resolves within the active palette. The override table gives the differences for all presets and custom combinations.

| Mercury role | Threads token | Light | Dark | Consumer or decision |
| --- | --- | --- | --- | --- |
| `deep` | `--x-deep` | `#f4f4f5` | `#0d0d0d` | Base deep ground; Threads dark overrides `--x-canvas` to `#181818` (override table). Mercury dark is `#131313`. |
| `sidebar` | `--x-sidebar` | `#f4f4f5` | `#151515` | Threads dark sidebar fill (base fallback `#181818`; override table). Mercury dark is `#191919`. |
| `surface` | `--x-surface` | `#ffffff` | `#151515` | Reading surfaces, composer, selected segments. |
| `raised` | `--x-raised` | `#ffffff` | `#1e1e1e` | Floating menus and presence panels. Mercury dark is `#1f1f1f`. Also feeds the existing composer fill recipe. |
| `control` | `--x-control` | `#efeff1` | `#262626` | Segmented track, picker input, neutral chips, operator bubble. |
| `hover` | `--x-hover` | `rgb(15 15 20 / 0.045)` | `rgb(255 255 255 / 0.03)` | Pointer feedback on rows and controls. |
| `selected` | `--x-selected` | `--x-hover` | `--x-hover` | Persistent row fill paired with explicit selected state. Mercury uses a 6% wash in both themes. A distinct wash needs a contrast and visual check before adoption. |
| `pressed` | `--x-pressed` | `rgb(15 15 20 / 0.08)` | `rgb(255 255 255 / 0.06)` | Button active feedback. The Agent graph toggle also uses it when pressed. Mercury dark is 8%. |
| `ink` | `--x-ink` | `#18181b` | `#ececef` | Titles and active controls. Mercury dark is `#efefef`. |
| `ink-muted` | `--x-ink-muted` | `#5f5f68` | `#a0a0a8` | Secondary labels, row metadata and time. |
| `ink-faint` | `--x-ink-faint` | `#94949c` | `#6a6a72` | Target use is disabled content and decorative marks. Migrate informative text and placeholders to an ink role that reaches 4.5:1 on its actual fill. |
| `border-subtle` | `--x-border-subtle` | `rgb(15 15 20 / 0.04)` | `rgb(255 255 255 / 0.06)` | Fine table rules. |
| `border-muted` | `--x-border-muted` | `rgb(15 15 20 / 0.07)` | `rgb(255 255 255 / 0.08)` | Dividers and segmented thumb hairline. |
| `border` | `--x-border` | `rgb(15 15 20 / 0.11)` | `rgb(255 255 255 / 0.12)` | Quiet control edges. An edge required to identify a control needs its own 3:1 check. |
| `border-strong` | `--x-border-strong` | `rgb(15 15 20 / 0.2)` | `rgb(255 255 255 / 0.18)` | Scrollbar thumb and stronger separators. |
| `checkbox-border` | — | — | — | Adopt with an interactive checkbox that needs a visible boundary. Verify 3:1 on its resting and selected grounds. Current transcript task markers are disabled. |
| `accent` | `--x-accent` | `#4f46e5` | `#818cf8` | Focus, caret and activity marks. Check the rendered ring where a component applies opacity. |
| `accent-ink` | `--x-accent-ink` | `#4338ca` | `#a5b4fc` | Links and references. |
| `accent-soft` | `--x-accent-soft` | `rgb(79 70 229 / 0.1)` | `rgb(129 140 248 / 0.12)` | Selection and state tint where the paired text passes contrast. |
| `success` | `--x-success` | `#1b7f46` | `#5ccb8a` | Confirmation and status marks. |
| `danger` | `--x-danger` | `#c42b2b` | `#f07171` | Errors and destructive actions, paired with a label or glyph. |
| `paper`, `paper-rule` | — | — | — | Omit both PDF page roles. Threads renders transcript content on its own canvas. |

The base values and aliases are in `src/styles.css:34-148` and `src/styles.css:150-212`.

| Override | Values |
| --- | --- |
| Console, light and dark | `--x-canvas` → `--x-surface`<br>`--x-composer-fill` and `--x-composer-focus` → `--x-raised`<br>`--x-inset` → `--x-control`<br>`--x-code` → `--x-deep`<br>`--x-code-edge` → `--x-border-muted`. |
| Console dark fallback sidebar | `--x-sidebar` = `#232323`. The explicit sidebar switch takes precedence. |
| Threads dark chat roles | `--x-canvas` = `#181818`<br>`--x-composer-fill` = `#333333`<br>`--x-composer-focus` = `#383838`<br>`--x-operator-bubble` = `#173e76`<br>`--x-operator-ink` = `#ffffff`<br>`--x-danger` = `#f58f8f`. |
| Desktop dark | `--x-deep` = `#1f1f1f`<br>`--x-sidebar` = `#242424`<br>`--x-surface` and `--x-raised` = `#333333`<br>`--x-control` and `--x-border` = `#383838`<br>`--x-selected` = `#454545`<br>`--x-danger` = `#f58f8f`<br>`--x-composer-focus` → `--x-control`<br>`--x-code` → `--x-deep`<br>`--x-code-edge` → `--x-border`. |
| Soft dark, including the Desktop preset | `--x-ink` = `#e4e4e4`<br>`--x-read` = `#c8c8c8`<br>`--x-ink-muted` = `#a1a1a1`<br>`--x-ink-muted-selected` = `#c8c8c8`<br>`--x-icon-ink` = `#8e8e8e`. |
| Explicit sidebar dark | Threads `#151515`, Console `#232323`, both with `--x-selected` → `--x-hover`. Desktop `#242424` with `--x-selected` = `#454545`. Desktop's selected sidebar rows set both muted ink and icon ink to `#c8c8c8` for either text tone. |

The overrides are in `src/styles.css:218-255` and `src/styles.css:266-301`. The Desktop chat palette also assigns `--x-ink-muted` from `--x-ink-muted-selected` on `[aria-selected="true"]`. That source variable is defined by the soft text layer. Check the selected element against its rendered ground before consolidating this selector with the separate Desktop sidebar override.

### Threads-specific roles

| Tokens | Base light / dark | Consumer and migration decision |
| --- | --- | --- |
| `--x-canvas`, `--x-inset` | `--x-deep`, `--x-surface` in light; Threads dark overrides canvas to `#181818` | Retain region roles for the thread ground and inset disclosures or cards. They allow palette assignments without component forks. |
| `--x-composer-fill`, `--x-composer-focus` | `--x-surface`, `--x-raised` in light; Threads dark overrides to `#333333` and `#383838` | Retain the multiline composer recipe. Focus changes the fill where a step exists and changes the shadow in every palette. |
| `--x-code`, `--x-code-edge` | `--x-surface`, light `--x-border-muted` / dark `transparent` | Retain the separate code frame roles. |
| `--x-read`, `--x-icon-ink`, `--x-ink-muted-selected` | `--x-ink`<br>`#5f5f68` / `#a0a0a8`<br>Selected ink is set by soft dark | Retain prose and non-text chrome roles. Preserve the Desktop selected-row lift so secondary text and icons pass independently. |
| `--x-segment` | `--x-surface` in both | Keep the surface-on-control recipe. Remove the alias once all three consumers use one recipe that directly references `--x-surface`. |
| `--x-role-manager`, `--x-role-lead`, `--x-role-worker` | `#2563eb`, `#15803d`, `#52525b` in both | Retain for labelled role chips. Check the chip text against each fill. Keep the system's pill geometry when migrating `RoleChip`. |
| `--x-role-manager-ink`, `--x-role-lead-ink` | `#2563eb` / `#6b9bff`<br>`#15803d` / `#5ccb8a` | Retain separate role label ink for `SessionTree`. |
| `--x-success-ink` | `#146839` / `#5ccb8a` | Retain accessible success text on its tint. |
| `--x-diff-add`, `--x-diff-del` | `#1b7f46` / `#5ccb8a`<br>`#c42b2b` / `#f07171` | Retain semantic diff aliases for file status in `CloseThreadDialog`. Keep the dark delete ink at `#f07171` unless its own ground requires a change. Desktop `--x-danger` differs. |
| `--x-note` | `#b45309` / `#fbbf24` | Retain caution and inference text for `CloseThreadDialog` and `AgentGraphView`. Check it on each tinted ground. |
| `--x-pr-open`, `--x-pr-draft`, `--x-pr-closed`, `--x-pr-merged` | `#059669`, `#71717a`, `#dc2626`, `#7c3aed` / `#6ee7b7`, `#a1a1aa`, `#fca5a5`, `#c4b5fd` | PR state marks on sidebar rows (XTRM-1307, t3code's `pullRequestIcons` tones). Non-text glyphs held to 3:1 on the sidebar and its selected row in every palette. |
| `--x-github`, `--x-github-hover`, `--x-github-ink` | `#24292f` / `#f0f6fc`<br>`#32383f` / `#ffffff`<br>`#ffffff` / `#24292f` | The composer uses the foreground and hover colours. The close dialog also uses the inverse ink on its primary button. Rename to neutral action roles when both consumers migrate together. |
| `--x-strip`, `--x-strip-open`, `--x-strip-ink`, `--x-strip-ink-faint` | Light `--x-raised`, `--x-control`, `--x-ink-muted`, `--x-ink-faint`. Dark `#1c1c1c`, `#262626`, `rgb(255 255 255 / 0.72)`, `rgb(255 255 255 / 0.45)`. | Retain the `SystemFooter` trigger-to-panel pairing. In its migration, test the footer's two glyphs on both grounds before choosing an ink role. |
| `--x-strip-ink-strong`, `--x-strip-rule`, `--x-strip-chip`, `--x-strip-chip-ink` | Light `--x-ink`, `--x-border-muted`, `--x-pressed`, `--x-ink-muted`. Dark `#ffffff`, `rgb(255 255 255 / 0.12)`, `rgb(255 255 255 / 0.12)`, `rgb(255 255 255 / 0.78)`. | Candidate removals. Each has a utility alias and no consumer under `src/` at the baseline. Confirm with a repository reference scan when removing them. |
| `--x-rail-indent`, `--x-rail-gutter`, `--x-rail-marker`, `--x-rail-pull`, `--x-rail-text` | `calc(1rem - 1px)`, `1.125rem`, `2px`, indent + `1px`, pull + gutter in both | Remove the unused Console NavRail definitions during the foundation migration. Threads hierarchy uses the inset and disclosure slot in `sidebar/geometry.ts`. |

Tailwind aliases and the shadcn utility bridge resolve to these roles (`src/styles.css:325-422`). A new token needs a rendered consumer. An alternate name needs an independent semantic role or a migration path.

### Drawn diagrams

A ```mermaid fence draws inside the transcript (`src/components/Mermaid.tsx`, DESIGN.md §6.6a). The drawing is a consumer of this cascade, never a second palette: `src/lib/mermaid.ts` reads the twelve `--x-*` values mermaid's theme variables need at draw time, so every one of the five presets and both themes paints the diagram correctly without a mermaid theme of its own. A theme, palette or text change redraws it against the new values.

Which roles a drawing uses: `deep` and `surface` for its planes, `control` and `raised` for a second plane or a note, `ink` for a title and a node label, `ink-muted` for a secondary label and an axis, `border-strong` for an edge and a node outline, `border-muted` for an internal divider, and the three roles that already carry meaning — `note` for a note, `danger` for a critical gantt bar, `accent` for today's line. `ink-faint` is deliberately unused: diagram labels are content, and `ink-faint` does not reach 4.5:1. The two ramp roles (`cScale0..11`, `pie1..12`, `git0..7`) alternate `deep`/`surface` and `control` rather than generating hues, because a tint ramp is the one thing this cascade forbids.

The floor is `11px`: mermaid's own defaults put a git commit label and a gantt axis at `10px`, and both are raised to the transcript's own small-text step. `npm run test:mermaid` sweeps every palette and both themes and fails if a drawing paints a colour that is not in this table, or if a label drops below the floor.

## Type

Use Figtree Variable for interface and transcript prose and Geist Mono Variable for code, shortcuts, and aligned numeric data. Keep lengths in `rem` and unitless line heights where proportion matters. Table values are equivalent pixels at a 16px root. Current CSS exposes `text-2xs` 10/14, `text-xs` 11.52/16, `text-sm` 13/20 and `text-base` 14/22 (`src/styles.css:386-400`).

| Interface role | Adoption target (size / line / weight) | First consumers |
| --- | --- | --- |
| Badge | 10 / 14 / 500 | Compact badge and inline marker. |
| Metadata and segmented label | 12 / 16 / 400, selected label 500 | Activity, menu hint, sidebar last line and optional issue title, view and settings switches. Provider glyphs use a 10px optical step in icon-ink; PR glyphs use state ink while the number uses muted text ink. |
| Pill label | 11 / 18 / 400, active 500 | Text pills. Keep role text legible on its coloured grounds. |
| Section label | 11 / 16 / 600, `0.06em` tracking | Sidebar group heading and menu group label. Keep the familiar wording. |
| Row, button and field label | 13 / 20 / 400, selected row 500 | Sidebar entries, actions, menus and regular form fields. |
| Compact row title | 13 / 18 / 500 | Headline inside a multi-line row where that shorter line box is needed. |
| Search field | 14 / 20 / 400 | Search-style picker inputs. Keep the 14/22 step where it serves a distinct current role. |
| Pane title | 15 / 22 / 600 | Pane heading, dialog subtitle where needed. |
| Dialog title | 18 / 24 / 600 | Close and launch overlays. |
| Numeric metadata | 11 / 16 / 400 mono, tabular figures | Dense aligned numbers, time and keyboard hints. |

Keep transcript typography separate from control labels. The composer prompt uses 16/24 and the channel prose uses 14px at `1.55` line height. Inline code scales with its text. Multi-line code has its own frame and size. Preserve these in the first component batches and check them as a separate reading family (`src/components/Composer.tsx:285`, `src/components/ChannelView.tsx:161`, `src/styles.css:431-525`).

## Spacing, radii, and size

Use the Mercury spacing steps of 2, 4, 6, 8, 12, 16, 20, 24 and 32px at the default root size. The roles are 2 for stacked rows and segmented track insets, 4 for chip groups and menu panel insets, 6 for compact detail gaps, 8 for icon-to-label spacing and compact gutters, 12 for pane and composer insets, 16 for primary gutters, and 20–32 for progressively larger groups and panels. Name the shared scale in the styling layer and use roles for geometry tied to a component family. Preserve wider transcript gutters and responsive lane limits as layout values. Allow measured exceptions for alignment and placement, such as the composer's unequal top and bottom padding. Keep single-pixel edges in CSS pixels.

Use 4px for key hints and pills, 6px for segment thumbs, compact rows, buttons and chips, 8px for segmented tracks, search-style inputs and desktop popovers, and 10px for dialogs and drawers. Threads declares the generic 6/8/10 steps in `src/styles.css:371-373`. The refined Threads surface roles (2026-12-17) are 16px agent/peer bubble, 18px operator bubble, 20px composer, 14px popup, and 10px sidebar row/code frame. Monograms are circular, as are state dots. The generic steps remain unchanged.

| Role | Current Threads | Adoption target |
| --- | --- | --- |
| Top bar | 44px in both header and sidebar crown | Name the shared 44px value. Mercury uses 48px. Change both together if that shell height is revisited. |
| Sidebar | 264px default, 220–360px resize range, overlay through 767px | Retain the 264px Mercury default and Threads resize and breakpoint behaviour. The live width remains layout state. |
| Single-line row | 28px and a 14px lead slot | Use one row height and leading column for tree and action rows. Size a two-line pane by its type and padding, about 48px today. Keep its metadata mounted and visible. |
| Section header | 32px | Measure the heading as a distinct role. Keep it separate from the 28px row density. |
| Segmented control and menu item | 28px track, 24px thumb, 32px context menu item | Share track and thumb geometry. Adopt 28px menu items on desktop after checking the action labels and hints. Keep or enlarge the touch target on narrow screens. |
| Search and field | New-thread picker and form fields 32px | A search-style input takes the Mercury 36px role. Retain the compact 32px role for regular fields. The composer grows with its content. |
| Chrome hit area and glyph | 28px with a 16px glyph | Name and keep the existing Console parity ruling. Mercury uses 32px with 18px structural glyphs. Treat the hit area, glyph box and stroke as separate properties. |
| Chip and pill | Role chip 16px tall. Other inline marks vary. | Take 22px for an interactive chip and 18px for a text pill when each gains a consumer. Leave status dots and monograms in their existing roles. |
| Reader pane and result sizing | The main column fills remaining space. Chat lane is 46rem, 72rem, Full or custom from 36rem. | Keep these layout values. Mercury's separate list width, result-row height and PDF details width have no Threads counterpart. |

Current geometry is in `src/components/ViewerHeader.tsx:70-88`, `src/components/sidebar/Sidebar.tsx:157-184`, `src/components/sidebar/geometry.ts:18-43`, `src/shell/layout.ts:9-18`, `src/shell/layout.ts:74-91` and `src/lib/chat-width.ts:14-31`. The 28px/16px chrome and borderless sidebar are explicit constraints in `scripts/sidebar-gate.mjs:432-451`.

### Elevation and component composition

| Role | Light | Dark | Use |
| --- | --- | --- | --- |
| `--x-shadow-float` | `0 10px 30px -12px rgb(15 15 20 / 0.22), 0 0 0 1px rgb(15 15 20 / 0.06)` | `0 18px 44px -12px rgb(0 0 0 / 0.72), 0 0 0 1px rgb(255 255 255 / 0.08)` | Raised menus, tooltips and floating layers. Equal to Mercury `shadow-float`. |
| `--x-shadow-panel` | Floating shadow's first layer | Floating shadow's first layer | Presence panel with no outline. |
| `--x-shadow-strip` | `0 3px 6px rgb(15 15 20 / 0.2), 0 14px 30px -6px rgb(15 15 20 / 0.34)` | `0 3px 6px rgb(0 0 0 / 0.5), 0 14px 30px -6px rgb(0 0 0 / 0.7)` | Settings foot trigger. Keep the closed/open pairing. |
| `--x-shadow-strip-open` | `0 6px 16px -4px rgb(15 15 20 / 0.24), 0 24px 56px -16px rgb(15 15 20 / 0.38)` | `0 6px 16px -4px rgb(0 0 0 / 0.6), 0 24px 56px -16px rgb(0 0 0 / 0.82)` | Expanded settings panel. |
| `--x-composer-shadow` | `0 6px 20px -10px rgb(15 15 20 / 0.12)` | `0 6px 22px -10px rgb(0 0 0 / 0.38)` | Composer borderless edge, resting. |
| `--x-composer-shadow-focus` | `0 8px 24px -10px rgb(15 15 20 / 0.16)` | `0 8px 26px -10px rgb(0 0 0 / 0.48)` | Composer borderless edge, focused. |

Read the shadow definitions at `src/styles.css:110-139` and `src/styles.css:195-202`. The composer and footer retain their explicit elevation recipes. Mercury's PDF page shadow has no corresponding surface.

- **Shell and rows.** Background separates the main pane and the sidebar. One-line rows and action rows share a leading glyph slot and a text gutter. Nested rows add the tree indent. Selected rows use a wash and a readable weight. The status column stays aligned when labels truncate or row actions appear.
- **Segmented controls.** HalfSwitch, ViewerHeader and SystemFooter share `src/shell/segmented.ts`. The control track has 2px padding and gap. The surface thumb has a 1px hairline and a 6px label inset so the settings groups fit the default sidebar width. Resting labels use muted ink. Selected labels use ink at weight 500. Each control keeps its own semantic roles and keyboard behaviour.
- **Menus and popovers.** Use a raised plane with an overlay shadow. Menu items align the 14px glyph, label and trailing hint. Hover and keyboard selection use the same wash. An action that needs confirmation opens the existing dialog.
- **Inputs and chips.** Compact search takes a neutral control fill, a clear focus indicator, and an 8px corner. Regular fields inherit the form control role. A chip combines 22px height, 6px corners and 12px text. A text pill combines 18px height, 4px corners and 11px text. Labels and states retain their meaning if colour is unavailable.

## Migration batches and gates

| Batch | Baseline evidence | Check to add or extend |
| --- | --- | --- |
| Foundations and segments | `src/components/ViewerHeader.tsx:16-34`, `src/shell/HalfSwitch.tsx:22-40` and `src/components/sidebar/SystemFooter.tsx:203-230` all already use surface on control with a hairline. Header and workspace entries use weight 500 throughout. Settings entries inherit regular weight. Their tracks also differ in gap. | Extend `scripts/sidebar-gate.mjs:452-470` to require all three groups. Assert computed padding, gap, corners, track and thumb height, label weights and colours. Require the fixture DOM and computed measurements, so a missing group fails the case. Add this document to `scripts/check-doc-citations.mjs`, then verify it catches a deliberate citation mismatch. |
| Shell, tree and footer | `src/components/sidebar/geometry.ts:18-43` supplies the tree metrics. `src/components/sidebar/ActionRow.tsx:35-41` repeats 28px height and carries a different inset from Mercury. `src/components/sidebar/Sidebar.tsx:181-184` uses a 12px medium heading. `src/components/sidebar/SessionTree.tsx:157-208` carries visible line-two metadata and the status column. | Measure row and heading height, icon slot, label inset by depth, and alignment of the trailing status and actions. Verify the foot trigger and expanded geometry. Exercise keyboard navigation, narrow overlay, long names and mixed chat/sidebar/text choices. |
| Menus, tooltips and form controls | `src/components/sidebar/RowMenu.tsx:15-18` uses a 14px overlay radius and 32px items. `src/shell/IconButton.tsx:56-66` uses 8px tooltip corners and faint shortcut text. `src/components/NewThreadDraft.tsx:125-136` shows a 32px picker field and a faint placeholder. | Measure menu rows, glyph boxes, input and overlay radii, and focus visibility by keyboard. Check actual text and marks on overlay, control and hover fills. Include every interactive state used to operate a control. |
| Thread, graph, presence and lifecycle surfaces | `src/components/RoleChip.tsx:35` is a 16px chip with literal radius. `src/components/AgentGraphView.tsx:200-205` has faint metadata. `src/components/CloseThreadDialog.tsx:38-48` consumes GitHub action colours and diff inks. | Compare content and controls in each surface against the type, spacing and elevation roles. Check accent, caution, destructive and role ink on their actual grounds. Exercise long dialogue, code, multi-line metadata, and the composer in its resting and focused states. |

The contrast script reports faint ink on the canvas as informational and evaluates segmented labels on the control plane (`scripts/contrast-check.mjs:128-166`). From the light palette values, the picker's faint placeholder on that plane is 2.62:1. Add computed checks for rendered foregrounds and grounds, including focus outlines with opacity.

Before each UI batch, audit every component in its family, including local primitives and direct call sites. Record intentional variations next to the named role. Use `npm run test:docs`, `npm run test:contrast` and `npm run test:sidebar` alongside typecheck, unit tests and build. Run browser fixtures at 1440px and 390px, light and dark, on a private tmux socket. Apply 4.5:1 for readable text, 7:1 for transcript prose on the canvas, and 3:1 for essential chrome and focus indications. Composite alpha against the rendered ground before checking contrast. Wherever component geometry depends on the root font size, include an enlarged root size. Hold the candidate to keyboard and pointer behaviour as well as screenshots.
