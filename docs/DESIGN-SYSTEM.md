# Echelon design system

Run `npm run design:preview` to open the [component example](../client/src/design-system/preview.tsx) locally. It uses the staff theme, keyboard controls, a compact table, sample quantities and a draft dialog. It has no business API client. The preview HTML is outside the [production entry list](../vite.config.ts).

## Who owns what

| Responsibility | Owner |
| --- | --- |
| Typography, colors, dimensions, light and dark appearances | [Theme](../client/src/design-system/theme.css) and [shared control styles](../client/src/design-system/controls.css) |
| Accessible controls, dialogs and tables | [UI components](../client/src/components/ui/) |
| Headers, panels, metrics, status and action placement | [Workspace components](../client/src/components/ui/workspace.tsx) and [their styles](../client/src/design-system/workspace.css) |
| Staff theme lifecycle, navigation and return context | [Staff shell](../client/src/components/layout/AppShell.tsx) and the calling workflow |
| Data, units, allowed actions, calculations, review and command outcome | Owning business API and the feature using it |

The shell calls [useStaffTheme](../client/src/design-system/use-staff-theme.ts) once. Its document scope includes Radix portals and resets when the shell unmounts. Only the authenticated shell activates it. Login, the customer account embed, returns portal and vendor app share controls with legacy defaults. Keep their [entry points](../client/src/App.tsx) independent. Verify them when changing a default. The preview can toggle the `dark` class on the root. It does not persist preferences.

The shared CSS bridges the existing Tailwind HSL channels to the workspace variables. Add a color once, with a readable foreground and a dark equivalent. Use semantic classes such as `text-muted-foreground` or `bg-primary`.

## Staff typography

[The theme](../client/src/design-system/theme.css) owns the local [Geist variable font](../client/src/design-system/Geist.woff2) (Latin, normal, weights 100–900). Keep the [OFL license](../client/public/Geist-LICENSE.txt) in the public assets so it ships with the font. System fonts cover missing glyphs and unavailable assets. Text and controls inherit Geist with tabular digits. Keep monospaced identifiers where needed.

Use a level-one heading for the page title and lower levels for sections. The theme assigns `--ec-title-tracking` (−0.018em) and `--ec-section-tracking` (−0.012em) to these headings, including shared cards and dialogs. Avoid local font imports and tracking overrides. Tightly tracked legacy headings use the same tokens. Uppercase labels can retain explicit wide spacing.

The staff shell covers the whole document, including portaled controls. Sign-in, password changes and access notices use `ec-staff-type` on their own container to adopt typography without activating the rest of the shell. Keep this scope off customer and vendor pages.

## Building a screen

1. Give the screen a recognizable title and one primary next action. Use `PageHeader` for a record and `ActionFooter` for the end of a form. Place the primary action in one of those locations. Use descriptive verbs. Preserve return location, filters, selection and focus.
2. Use `MetricStrip` for a few labeled server-provided values. Keep unknown, zero and blank distinct. Use `StatusPill` with visible text for neutral, informational, successful, attention and error states. Use accessible live feedback when an outcome changes.
3. Group related fields in a `WorkspacePanel`. Use shared `Label`, `Input`, `Select`, `Button` and `Dialog`. Use [InventoryLocationCombobox](../client/src/components/inventory/InventoryLocationCombobox.tsx) for warehouse and inventory-location choices. Keep one form per action across entry points. Preserve drafts on conflicts and failures. Block repeat submission while the outcome is unknown.
4. Keep comparison tables dense, numbers aligned, and units explicit. Prioritize the bin, quantity and scan feedback on a handheld. Keep the [scanner capture input](../client/src/pages/picking/PickingActiveItemView.tsx) focusable. Test changes to that input on the actual scanner.
5. Show the effect before a consequential submission. Keep permissions, confirmation and server checks intact. Navigating, refreshing and viewing a preview must not post domain changes.

```tsx
import { Button } from "@/components/ui/button";
import { PageHeader, StatusPill } from "@/components/ui/workspace";

export function CountHeading({ onReview }: { onReview: () => void }) {
  return (
    <PageHeader
      title="Count stock"
      status={<StatusPill tone="neutral">Draft</StatusPill>}
      primaryAction={<Button type="button" onClick={onReview}>Review count</Button>}
    />
  );
}
```

## Enforcement

[Fast CI guards](../.github/workflows/ci.yml) run the [policy tests](../scripts/design-system/check.test.mjs) and the [source check](../scripts/design-system/check.mjs) on pull requests and pushes to main. The required **Typecheck + unit tests** job depends on this preflight and [browser checks](../test/browser/app-bootstrap.spec.ts). Pull requests compare the checked-out merge tree against the base SHA. Pushes compare with the previous SHA. Missing Git evidence is an error.

- `npm run design:check` checks tracked and untracked work against HEAD. For an entire committed branch, run `npm run design:check -- --base <full-base-SHA>`. Run `npm run design:test` to test the checker.
- The [policy](../scripts/design-system/policy.mjs) inspects changed client source under `client/src`. Existing findings are compared within their originating file and declaration. Adding another violation elsewhere cannot spend an allowance from a deleted file. Renames recognized by Git keep their own history.
- New raw controls, direct Radix control imports, feature stylesheets and hardcoded visual values trigger [actionable diagnostics](../scripts/design-system/inspect.mjs). Use layout utilities, semantic colors and explicit geometry. Native links, form structure and hidden metadata inputs remain available.
- The two library directories and test sources have specific exemptions. Keep the libraries generic. Never put business actions or feature-specific pages there. Prefer adding a shared variant and a test when a pattern is missing.

## Review before merge

Static checks cannot validate intent or arbitrary runtime-generated markup. Review the actual screen with real controls. Check small and large screens, zoom, long text, light and dark colors, empty and failed loads, keyboard focus and return, and accessibility names. Verify that overflow stays inside a table or dialog and a footer never hides a focused field. Exercise permission denial, stale data, retries and cancellation in the feature tests.

Run `npx playwright test --config playwright.app-bootstrap.config.ts` for the shell and component guide. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` to a local Chrome path when needed. Include the affected journey tests, both TypeScript checks and the production build. For rollback, revert the affected UI change as a unit, including its shared CSS and component hooks. No schema migration is part of this system.
