import { expect, test } from "@playwright/test";
import { staffAuthorityFixture } from "./fixtures/staff-authority.fixture";

test("the real application resolves eager page imports and renders login", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => {
    if (response.status() >= 400 && response.request().resourceType() === "script")
      errors.push(`Module response ${response.status()}: ${new URL(response.url()).pathname}`);
  });
  // Exercise main.tsx and App.tsx themselves. Never replace the HTML/entrypoint
  // with a feature harness: this gate owns their full eager import graph.
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== "GET") {
      errors.push(`Unexpected startup mutation: ${route.request().method()} ${path}`);
      return route.abort();
    }
    return route.fulfill({ status: path === "/api/auth/me" ? 401 : 200, json: {} });
  });
  await page.goto("/login");
  await expect(page.getByTestId("input-username")).toBeVisible();
  await expect(page.locator("html")).not.toHaveAttribute("data-echelon-theme");
  // Login keeps its explicit h-12 override, outside the staff theme.
  await expect(page.getByTestId("input-username")).toHaveCSS("height", "48px");
  await expect(page.getByTestId("input-password")).toBeVisible();
  await page.getByTestId("input-username").fill("bootstrap-smoke");
  await page.getByTestId("input-password").fill("synthetic-password");
  await expect(page.getByTestId("button-login")).toBeEnabled();
  await expect(page.getByTestId("input-username")).toHaveValue("bootstrap-smoke");
  expect(errors).toEqual([]);
});

test("the granted staff shell owns document styling only for its lifetime", async ({ page }) => {
  const authority = staffAuthorityFixture({
    user: { id: "demo", username: "demo", role: "staff" },
    permissions: ["purchasing:view"],
    systemRoles: [],
    assignedRoles: [{ id: 101, name: "Buyer", isSystem: false }],
  });
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/auth/me") return route.fulfill({ json: authority });
    if (path === "/api/notifications") return route.fulfill({ json: [] });
    if (path === "/api/notifications/unread-count") return route.fulfill({ json: { count: 0 } });
    return route.fulfill({ json: {} });
  });
  // A denied page still renders the real shell, without starting feature queries.
  await page.goto("/inventory");
  const root = page.locator("html");
  await expect(root).toHaveAttribute("data-echelon-theme", "staff");
  const nav = page.getByRole("navigation", { name: "Main navigation" });
  await expect(nav.getByRole("button", { name: "Inventory" })).toHaveCount(0);
  await nav.getByRole("button", { name: "Purchasing", exact: true }).click();
  await expect(nav.getByRole("link", { name: "Purchase Orders" })).toBeVisible();
  await page.getByRole("button", { name: "Collapse", exact: true }).click();
  await page.getByRole("button", { name: "Expand navigation" }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Open navigation" }).click();
  const sheet = page.getByRole("dialog", { name: "Navigation Menu" });
  await expect(sheet).toHaveCSS("background-color", "rgb(246, 248, 251)");
  await expect(sheet.getByRole("link", { name: "Purchase Orders" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await page.evaluate(() => window.history.pushState(null, "", "/customer-returns"));
  await expect(root).not.toHaveAttribute("data-echelon-theme");
});

for (const width of [320, 390, 1280]) {
  test(`shared workspace fits ${width}px and preserves a draft through portals`, async ({ page }) => {
    const unexpected: string[] = [];
    page.on("pageerror", error => unexpected.push(error.message));
    page.on("request", request => {
      if (new URL(request.url()).pathname.startsWith("/api/")) unexpected.push(request.url());
    });
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/design-system.html");
    await expect(page.getByRole("heading", { name: "Design system" })).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => Array.from(document.fonts).some(font =>
      font.family.includes("Echelon Inter") && font.status === "loaded"))).toBe(true);
    const note = page.getByRole("textbox", { name: "Note" });
    const review = page.getByRole("button", { name: "Review note" });
    await expect(note).toHaveCSS("height", "44px");
    await expect(note).toHaveCSS("border-radius", "11px");
    await expect(review).toHaveCSS("background-color", "rgb(5, 99, 206)");
    await expect(page.getByRole("region", { name: "Inventory by bin" })).toHaveCSS("border-radius", "18px");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.getByRole("combobox").click();
    await page.getByRole("option", { name: "Bin label" }).click();
    await note.fill("Check the second shelf");
    await note.press("Tab");
    await expect(review).toBeFocused();
    await expect(review).toHaveCSS("outline-width", "3px");
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Review note" });
    await expect(dialog).toHaveCSS("background-color", "rgb(255, 255, 255)");
    await expect(dialog).toContainText("Bin label");
    await expect(dialog).toContainText("Check the second shelf");
    await page.keyboard.press("Escape");
    await expect(review).toBeFocused();
    await page.getByRole("button", { name: "Dark mode" }).click();
    await expect(note).toHaveValue("Check the second shelf");
    await review.click();
    await expect(dialog).toHaveCSS("background-color", "rgb(17, 23, 34)");
    await expect(dialog).toBeInViewport({ ratio: 1 });
    await dialog.getByRole("button", { name: "Back to draft" }).click();
    await expect(review).toBeFocused();
    expect(unexpected).toEqual([]);
  });
}
