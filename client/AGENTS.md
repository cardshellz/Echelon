# Echelon client

Follow [the shared UI standard](../docs/DESIGN-SYSTEM.md) and [coding standards](../docs/AGENT-CODING-STANDARDS.md) when creating or changing client screens.

- Build with `@/components/ui` and `@/components/ui/workspace`. Add missing reusable behavior there, with tests. Keep business rules and feature-specific code in the owning module.
- Keep colors, control styling and spacing conventions in `src/design-system`. Use semantic utilities in features. Preserve accessible names, permission checks, keyboard and handheld behavior.
- Use the same form for an action across entry points. Preserve a draft on error. Confirm consequential changes against the owner's reviewed result.
- Run `npm run design:check` before committing. After committing, pass `-- --base <full-base-SHA>` for the whole branch. Test affected user journeys. Never work around the guard by moving a page into a library or test directory.
