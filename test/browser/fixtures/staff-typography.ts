import { expect, type Locator } from "@playwright/test";

// The same tracking must scale with each page's responsive heading size.
export async function expectStaffHeading(heading: Locator, kind: "page" | "section") {
  await expect(heading).toHaveCSS("font-family", /^"?Echelon Geist"?,/);
  const tracking = await heading.evaluate(element => {
    const style = getComputedStyle(element);
    return Number.parseFloat(style.letterSpacing) / Number.parseFloat(style.fontSize);
  });
  expect(tracking).toBeCloseTo(kind === "page" ? -0.018 : -0.012, 4);
}
