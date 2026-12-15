import { readFileSync } from "node:fs";
import postcss from "postcss";
import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Badge } from "../../badge";
import { Button, buttonVariants } from "../../button";
import { Card, CardContent } from "../../card";
import { Input } from "../../input";
import { Label } from "../../label";
import { Select, SelectTrigger, SelectValue } from "../../select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../../table";
import { Textarea } from "../../textarea";

describe("shared control compatibility", () => {
  it("keeps dense sizing separate from the default and icon targets", () => {
    expect(buttonVariants()).toContain("ec-button-default");
    expect(buttonVariants({ size: "icon" })).toContain("ec-button-icon");
    const compact = render(h(Button, { size: "sm", disabled: true, type: "submit" }, "Save"));
    expect(compact).toContain("min-h-8");
    expect(compact).not.toContain("ec-button-default");
    expect(compact).toContain('type="submit"');
    expect(compact).toContain('disabled=""');
  });

  it("keeps links as links and permits local utility overrides", () => {
    const link = render(h(Button, {
      asChild: true,
      className: "rounded-none text-xs px-0",
    }, h("a", { href: "/receiving" }, "Receive")));
    expect(link).toContain('<a href="/receiving"');
    expect(link).not.toContain("<button");
    expect(link).toContain("ec-focus");
    expect(link).toContain("rounded-none text-xs px-0");
    expect(link).not.toMatch(/rounded-md|text-sm|px-4/);
  });

  it("preserves zero, labels, field metadata and compact overrides", () => {
    const label = render(h(Label, { htmlFor: "count" }, "Count"));
    const input = render(h(Input, {
      id: "count", type: "number", defaultValue: 0, className: "h-8 w-20",
      "aria-invalid": true, "aria-describedby": "count-help",
    }));
    expect(label).toContain('for="count"');
    expect(input).toContain('id="count"');
    expect(input).toContain('value="0"');
    expect(input).toContain('aria-invalid="true"');
    expect(input).toContain('aria-describedby="count-help"');
    expect(input).toContain("h-8 w-20");
    expect(input).not.toContain("w-full");
    const notes = render(h(Textarea, { defaultValue: "Seal intact", rows: 3 }));
    expect(notes).toContain('rows="3"');
    expect(notes).toContain(">Seal intact</textarea>");
  });

  it("retains Radix trigger semantics without adding wrapper controls", () => {
    const select = render(h(Select, { disabled: true },
      h(SelectTrigger, { "aria-label": "Bin", className: "h-8" },
        h(SelectValue, { placeholder: "Choose a bin" }))));
    expect(select).toContain('role="combobox"');
    expect(select).toContain('aria-label="Bin"');
    expect(select).toContain("Choose a bin");
    expect(select).toContain("disabled");
    expect(select).toContain("h-8");
  });

  it("retains table semantics, caller alignment and explicit status text", () => {
    const selected = { "aria-selected": true, "data-state": "selected" };
    const panel = render(h(Card, { className: "rounded-none" },
      h(CardContent, { className: "p-0" },
        h(Table, { "aria-label": "Stock" },
          h(TableHeader, null, h(TableRow, null, h(TableHead, { scope: "col" }, "Stock"))),
          h(TableBody, null, h(TableRow, selected,
            h(TableCell, { className: "text-right py-0" },
              h(Badge, { className: "bg-green-600" }, "3 available"))))))));
    expect(panel).toContain('aria-label="Stock"');
    expect(panel).toContain('scope="col"');
    expect(panel).toContain('data-state="selected"');
    expect(panel).toContain("text-right py-0");
    expect(panel).toContain("bg-green-600");
    expect(panel).not.toContain("bg-primary");
    expect(panel).toContain("3 available");
  });
});

describe("staff appearance boundary", () => {
  it("keeps themed declarations opt-in and below caller utilities", () => {
    const sheet = postcss.parse(readFileSync("client/src/design-system/controls.css", "utf8"));
    const layers = sheet.nodes.filter(node => node.type === "atrule" && node.name === "layer");
    expect(layers).toHaveLength(1);
    const [layer] = layers;
    if (layer.type !== "atrule") throw new Error("Missing control layer");
    expect(layer.params).toBe("components");
    sheet.walkDecls(declaration => {
      let parent = declaration.parent;
      let scoped = false;
      while (parent && parent.type !== "root" && parent !== layer) {
        if (parent.type === "atrule" && parent.name === "variant" && parent.params === "staff") scoped = true;
        parent = parent.parent;
      }
      expect(parent).toBe(layer);
      expect(scoped, declaration.toString()).toBe(true);
      expect(declaration.important).toBeFalsy();
    });
  });
});
