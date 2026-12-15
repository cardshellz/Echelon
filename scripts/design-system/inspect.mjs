import ts from "typescript";

const CONTROLS = new Set([
  "button", "input", "select", "option", "optgroup", "textarea", "label", "dialog",
  "progress", "table", "caption", "thead", "tbody", "tfoot", "tr", "th", "td",
]);
const ACTION_ROLES = new Set([
  "button", "checkbox", "combobox", "dialog", "listbox", "menuitem", "radio", "slider", "switch", "tab", "textbox",
]);
const GEOMETRY = /^(?:(?:min|max)?(?:width|height)|top|left|bottom|right|inset|transform(?:Origin)?|grid(?:Template)?(?:Rows?|Columns?)|flexBasis|aspectRatio)$/i;
const VISUAL = /^(?:(?:background|border|outline|text|stop|flood)?color|fill|stroke|background|boxShadow|textShadow)$/i;
const TOKEN = /^(?:var\(--[\w-]+\)|(?:hsl|rgb)\(var\(--[\w-]+\)\)|currentColor|transparent|inherit|none)$/i;
const COLOR_NAME = /color|palette|theme|^(?:fill|stroke|background|swatch|bg|fg|tone|tint)$/i;
const ID_ATTRIBUTES = new Set(["id", "name", "type", "role", "aria-label", "data-testid", "onClick", "onChange"]);
const CSS_IMPORT = /\.(?:css|pcss|postcss|scss|sass|less|styl|stylus)(?:[?#]|$)/i;
const STYLE_LIBRARY = /^(?:styled-components|@emotion\/(?:react|styled|css)|@stitches\/react)(?:\/|$)/;

// Match actual utility names, including variants, opacity and important markers.
// Layout classes and semantic colors such as text-muted-foreground stay available.
const PALETTE = /(?:^|[:!])(?:bg|text|from|via|to|border(?:-[xytrblse])?|divide|ring(?:-offset)?|outline|shadow|inset-shadow|inset-ring|drop-shadow|decoration|accent|caret|fill|stroke|placeholder)-(?:(?:black|white)|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:\d+|~)|~-\d+)(?:[!/]|$)/;
const ARBITRARY = /(?:^|[:!])(?:bg|text|from|via|to|font|leading|tracking|rounded(?:-\w+)?|border(?:-[xytrblse])?|ring(?:-offset)?|outline|shadow|drop-shadow|decoration|accent|caret|fill|stroke|placeholder)-\[/;
const CSS_PROPERTY = /(?:^|[:!])\[(?:color|background[\w-]*|font[\w-]*|border[\w-]*|box-shadow|text-shadow|fill|stroke):/i;
const CSS_COLOR = /(?:#[\da-f]{3,8}\b|(?:rgba?|hsla?|(?:ok)?l(?:ab|ch)|color|hwb)\()/i;

function isHardcodedUtility(word) {
  if (PALETTE.test(word)) return true;
  if (!ARBITRARY.test(word) && !CSS_PROPERTY.test(word) && !(word.includes("[") && CSS_COLOR.test(word))) return false;
  const payload = word.slice(word.lastIndexOf("[") + 1, word.lastIndexOf("]"));
  return !TOKEN.test(payload.replace(/^[\w-]+:/, ""));
}

function literal(node) {
  if (!node) return null;
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isJsxExpression(node) || ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return literal(node.expression);
  return null;
}

function propertyName(node) {
  if (ts.isIdentifier(node)) return node.text;
  return literal(ts.isComputedPropertyName(node) ? node.expression : node);
}

function getAttribute(node, name) {
  return node.attributes.properties.find(attr => ts.isJsxAttribute(attr) && attr.name.getText() === name);
}

function isTag(node) {
  return ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node);
}

// Key the debt to the enclosing declaration and nearest element, never just a
// repository-wide count. Changes to handler/field identity constitute new use.
function ownerKey(node) {
  const keys = [];
  let foundTag = false;
  for (let item = node; item; item = item.parent) {
    if (ts.isVariableDeclaration(item) || ts.isFunctionDeclaration(item) || ts.isMethodDeclaration(item) ||
        ts.isClassDeclaration(item) || ts.isPropertyAssignment(item)) {
      if (item.name) keys.push(item.name.getText());
    }
    if (!foundTag && isTag(item)) {
      foundTag = true;
      keys.push(item.tagName.getText());
      for (const attr of item.attributes.properties) {
        if (!ts.isJsxAttribute(attr) || !ID_ATTRIBUTES.has(attr.name.getText())) continue;
        keys.push([attr.name.getText(), literal(attr.initializer) ?? attr.initializer?.getText()]);
      }
      // Otherwise two unrelated bare buttons in one render share the same key.
      if (keys.length === 1 && CONTROLS.has(keys[0]) && ts.isJsxElement(item.parent)) {
        keys.push(item.parent.children.filter(ts.isJsxText).map(child => child.text.trim()).filter(Boolean));
      }
    }
  }
  return keys;
}

function inspectStyle(value, node, report) {
  if (value && (ts.isJsxExpression(value) || ts.isParenthesizedExpression(value) ||
      ts.isAsExpression(value) || ts.isSatisfiesExpression(value))) {
    return inspectStyle(value.expression, node, report);
  }
  if (!value || !ts.isObjectLiteralExpression(value)) {
    report(node, "inline-style", node.getText(), "Use a shared variant or an explicit geometry-only style object.");
    return;
  }
  for (const property of value.properties) {
    const key = property.name && propertyName(property.name);
    if (key && GEOMETRY.test(key)) continue;
    if (key && ts.isPropertyAssignment(property) && TOKEN.test(literal(property.initializer) ?? "")) continue;
    report(property, "inline-style", property.getText(), "Move visual styles to a shared component or use a semantic token.");
  }
}

function inspectTag(tag, report) {
  const name = tag.tagName.getText();
  const type = getAttribute(tag, "type");
  const hidden = name === "input" && literal(type?.initializer) === "hidden"
    && !tag.attributes.properties.slice(tag.attributes.properties.indexOf(type) + 1).some(ts.isJsxSpreadAttribute);
  const role = literal(getAttribute(tag, "role")?.initializer);
  const native = /^[a-z][\w-]*$/.test(name);
  const clicked = getAttribute(tag, "onClick");
  const clickOnlyLink = name === "a" && !getAttribute(tag, "href") && clicked;
  const manualControl = (name === "span" || name === "div") && clicked &&
    (getAttribute(tag, "tabIndex") || getAttribute(tag, "onKeyDown") || getAttribute(tag, "onKeyUp"));
  if (!hidden && (CONTROLS.has(name) || (native && ACTION_ROLES.has(role)) || clickOnlyLink || manualControl)) {
    report(tag, "raw-control", name, `Use the shared control from @/components/ui instead of <${name}>.`);
  }
  if (name === "style" || (name === "link" && literal(getAttribute(tag, "rel")?.initializer) === "stylesheet")) {
    report(tag, "feature-css", name, "Put styles in the design system.");
  }
  for (const attr of tag.attributes.properties) {
    if (!ts.isJsxAttribute(attr)) continue;
    const prop = attr.name.getText();
    const text = literal(attr.initializer);
    if (prop === "style") inspectStyle(attr.initializer, attr, report);
    if (prop === "dangerouslySetInnerHTML") {
      report(attr, "raw-html", attr.getText(), "Use a reviewed shared renderer for externally supplied HTML.");
    }
    if (prop === "as" && CONTROLS.has(text)) {
      report(attr, "raw-control", text, "Use a shared control instead of a polymorphic native control.");
    }
    if (prop === "css" || prop === "sx") {
      report(attr, "inline-style", attr.getText(), "Use shared styles instead of a local CSS prop.");
    }
    if (VISUAL.test(prop) && attr.initializer) {
      const value = ts.isJsxExpression(attr.initializer) ? attr.initializer.expression : attr.initializer;
      inspectColor(value, prop, report);
    }
  }
}

function inspectColor(value, prop, report) {
  if (value && ts.isConditionalExpression(value)) {
    inspectColor(value.whenTrue, prop, report);
    inspectColor(value.whenFalse, prop, report);
    return;
  }
  const text = literal(value);
  if (text && !TOKEN.test(text) && !/^url\(#[-\w]+\)$/.test(text)) {
    report(value, "palette", text, `Use a semantic color for ${prop}.`);
  }
}

function inspectImport(specifier, report) {
  const path = literal(specifier);
  if (!path) return;
  if (CSS_IMPORT.test(path) || STYLE_LIBRARY.test(path)) {
    report(specifier, "feature-css", path, "Import shared UI primitives. Centralize styles in the design system.");
  }
  if (path.startsWith("@radix-ui/react-") && path !== "@radix-ui/react-slot") {
    report(specifier, "raw-control", path, "Use the shared UI adapter instead of importing a primitive directly.");
  }
}

function inspectCall(node, report) {
  const name = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText();
  const tag = literal(node.arguments[0]);
  if (name === "require" || name === "import") inspectImport(node.arguments[0], report);
  if (name === "insertAdjacentHTML") {
    report(node, "raw-html", node.getText(), "Use a reviewed shared renderer for externally supplied HTML.");
  }
  if (/^(?:createElement|_?jsx[s]?)$/.test(name) && (CONTROLS.has(tag) || tag === "style")) {
    report(node, "raw-control", tag, `Use a shared component instead of creating ${tag}.`);
  }
  if ((name === "setAttribute" && tag === "style") || (name === "setProperty" && /\.style\b/.test(node.expression.getText()))) {
    report(node, "inline-style", node.getText(), "Use shared styles instead of imperative style changes.");
  }
}

// Check explicit palette declarations without treating links or order numbers
// such as "#123456" as colors. Inline style objects are checked separately.
function inspectPaletteSource(node, report) {
  const value = node.text.trim();
  if (!/^(?:#[\da-f]{3,8}$|(?:rgba?|hsla?|(?:ok)?l(?:ab|ch)|color|hwb)\()/i.test(value) || TOKEN.test(value)) return;
  let visual = false;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isObjectLiteralExpression(parent) || ts.isArrayLiteralExpression(parent) || ts.isAsExpression(parent)) continue;
    if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) {
      const name = propertyName(parent.name);
      if (name === "style") return;
      if (name && COLOR_NAME.test(name)) visual = true;
      continue;
    }
    if (ts.isJsxExpression(parent) && ts.isJsxAttribute(parent.parent) && parent.parent.name.getText() === "style") return;
    break;
  }
  if (visual) report(node, "palette", value, "Use a semantic token for this color.");
}

function isConcat(node) {
  return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;
}

function classText(node) {
  if (isConcat(node)) return classText(node.left) + classText(node.right);
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map(span => (literal(span.expression) ?? "~") + span.literal.text).join("");
  }
  return literal(node) ?? "~";
}

function inspectClasses(node, report) {
  if (isConcat(node.parent)) return;
  const text = classText(node);
  if (!text.includes("-") && !text.includes("[")) return;
  for (const word of text.split(/\s+/)) {
    if (isHardcodedUtility(word)) {
      report(node, "palette", word, `Replace ${word.slice(0, 80)} with a semantic style or shared variant.`);
    }
  }
}

export function inspectUi(source) {
  const result = [];
  function report(node, rule, evidence, message) {
    const key = JSON.stringify([rule, evidence, ...ownerKey(node)]);
    const at = source.getLineAndCharacterOfPosition(node.getStart(source));
    result.push({ key, rule, message, line: at.line + 1, column: at.character + 1 });
  }

  function visit(node) {
    if (isTag(node)) inspectTag(node, report);
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) inspectImport(node.moduleSpecifier, report);
    if (ts.isCallExpression(node)) inspectCall(node, report);
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || isConcat(node)) inspectClasses(node, report);
    if (ts.isStringLiteralLike(node)) inspectPaletteSource(node, report);
    if (ts.isTaggedTemplateExpression(node) && /^(?:styled(?:[.(]|$)|css$|createGlobalStyle$)/.test(node.tag.getText())) {
      report(node, "feature-css", node.getText(), "Use the shared design-system stylesheet.");
    }
    // Plain data options such as Intl.NumberFormat({ style: "currency" }) are not CSS.
    if (ts.isPropertyAssignment(node) && propertyName(node.name) === "style" &&
        (ts.isObjectLiteralExpression(node.initializer) || ts.isJsxSpreadAttribute(node.parent.parent))) {
      inspectStyle(node.initializer, node, report);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const target = node.left.getText();
      if (/\.style(?:\.|\[|$)/.test(target)) {
        report(node, "inline-style", node.getText(), "Use shared styles instead of imperative style changes.");
      }
      if (/\.(?:inner|outer)HTML$/.test(target)) {
        report(node, "raw-html", node.getText(), "Use a reviewed shared renderer for externally supplied HTML.");
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return result;
}
