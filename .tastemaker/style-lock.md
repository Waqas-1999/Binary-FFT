# Style lock

Source of truth for tokens is the project design system (`docs/02-design-system.md`,
`packages/ui/src/styles/tokens.css`). This lock does not add colors, fonts, radii or motion; it records
how the trading terminal applies them.

## Direction contract (trading terminal, Phase 3A)

- **Thesis:** calm instrument, not a cockpit. The chart is the only large visual; everything else is a
  short vertical answer to "Asset → How long? → How much? → UP/DOWN".
- **Surface type:** app shell / data view. No marketing motion, no scroll storytelling.
- **First viewport (mobile 320-430):** market header (asset button, last price, Demo badge) → chart
  (clamp 16rem-28rem tall) → trade panel (How long + How much side by side, payout line, DOWN | UP).
- **First viewport (lg+):** full-height grid `chart 1fr | panel 20rem`, no page header, no container max-width.
- **System:** existing `@repo/ui` (Button, IconButton, BottomSheet, SearchInput, NumberInput, Badge,
  Skeleton, ErrorState, EmptyState) + one new primitive, `SegmentedControl` (native radios, same look
  as ThemeSelector).
- **Risk:** demo data being mistaken for live prices. Countered by a persistent warning-tone "Demo data" badge.

## Color contract

Only semantic tokens. Chart colors are read at runtime from CSS variables: canvas `surface`, grid
`border`, axis text `text-secondary`, crosshair `text-muted`, candles/bars `up`/`down`, line `brand`.
Direction buttons: tinted fills (`up/12`, `down/12`) with `up-text`/`down-text` labels, arrow icon + word.

## Density & spacing

Panel padding `p-4` (mobile) / `p-5` (desktop); section gap `gap-4`; controls `min-h-11`; direction
buttons `min-h-14`. Numbers `tabular-nums`. Price `text-h2`, possible return `text-h2`.

## Motion

CSS only (project forbids animation libraries): `transition-control`, `pressable`, BottomSheet's
`@starting-style`. No price flash animation; reduced motion respected by the global rule.

## Assets

None fetched. The chart is the visual; icons are Lucide (project rule). No photography or illustration.

## Aesthetic mode

None.
