import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Button } from "../../button";
import {
  ActionFooter,
  MetricStrip,
  PageHeader,
  StatusPill,
  WorkspacePanel,
  type StatusTone,
} from "../../workspace";

describe("workspace headings and actions", () => {
  it("renders the page title, a separate text status and one supplied action", () => {
    const html = renderToStaticMarkup(createElement(PageHeader, {
      title: "Orders & receipts",
      description: "Recent changes",
      status: createElement(StatusPill, { tone: "attention", children: "Needs review" }),
      primaryAction: createElement(Button, { type: "button" }, "New order"),
    }));

    expect(html).toContain("<h1>Orders &amp; receipts</h1>");
    expect(html).toContain("Recent changes");
    expect(html).toContain("Needs review");
    expect(html.match(/<button\b/g)).toHaveLength(1);
    expect(html).toContain("New order");
  });

  it("adds no control or empty description when the caller supplies only a title", () => {
    const html = renderToStaticMarkup(createElement(PageHeader, { title: "Stock" }));
    expect(html).toContain("<h1>Stock</h1>");
    expect(html).not.toMatch(/<button\b|<a\b|ec-workspace-description/);
  });

  it("names each section from its own heading, including repeated titles", () => {
    const html = renderToStaticMarkup(createElement("main", null,
      createElement(WorkspacePanel, { title: "Items", children: "A" }),
      createElement(WorkspacePanel, { title: "Items", children: "B" }),
    ));
    const sections = [...html.matchAll(/<section\b[^>]*aria-labelledby="([^"]+)"/g)];
    const headings = [...html.matchAll(/<h2\b[^>]*id="([^"]+)"[^>]*>Items<\/h2>/g)];
    const names = sections.map(match => match[1]);

    expect(sections).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
    expect(names).toEqual(headings.map(match => match[1]));
  });

  it("preserves the footer action order, accessible name and disabled submit behavior", () => {
    const html = renderToStaticMarkup(createElement(ActionFooter, {
      "aria-label": "Review actions",
      summary: "Waiting for confirmation",
      secondaryAction: createElement(Button, { type: "button", variant: "secondary" }, "Back"),
      primaryAction: createElement(Button, { type: "submit", disabled: true, form: "review" }, "Confirm"),
    }));

    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Review actions"');
    expect(html).toContain("Waiting for confirmation");
    expect(html).toMatch(/<button\b[^>]*type="button"[^>]*>Back<\/button>/);
    expect(html).toMatch(/<button\b(?=[^>]*type="submit")(?=[^>]*disabled)(?=[^>]*form="review")[^>]*>Confirm<\/button>/);
    expect(html.indexOf("Back")).toBeLessThan(html.indexOf("Confirm"));
  });
});

describe("workspace values", () => {
  it("pairs labels with supplied values and keeps zero, blank and unknown distinct", () => {
    const html = renderToStaticMarkup(createElement(MetricStrip, {
      "aria-label": "Quantities",
      metrics: [
        { label: "Counted", value: 0, detail: "pieces" },
        { label: "Pending input", value: "" },
        { label: "Expected", value: "Unknown" },
      ],
    }));
    expect(html).toContain('aria-label="Quantities"');
    expect(html).toMatch(/<dt>Counted<\/dt><dd><div[^>]*>0<\/div><div[^>]*>pieces<\/div><\/dd>/);
    expect(html).toMatch(/<dt>Pending input<\/dt><dd><div[^>]*><\/div><\/dd>/);
    expect(html).toMatch(/<dt>Expected<\/dt><dd><div[^>]*>Unknown<\/div><\/dd>/);
  });

  it("omits an empty metric list", () => {
    expect(renderToStaticMarkup(createElement(MetricStrip, { metrics: [] }))).toBe("");
  });

  const tones: StatusTone[] = ["neutral", "info", "positive", "attention", "error"];
  it.each(tones)("keeps visible text alongside the %s status color", (tone) => {
    const html = renderToStaticMarkup(createElement(StatusPill, { tone, children: "Order status" }));
    expect(html).toContain(`data-tone="${tone}"`);
    expect(html).toContain(">Order status</span>");
  });
});
