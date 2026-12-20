// The handoff's per-component code, the way the Figma MCP hands a coding
// agent code for each part of a design: for every new or changed component
// of the mock, its markup and exactly the CSS that styles it, with the
// product's own class names and the design variables those rules use. A
// developer's agent builds from real values instead of reading one 6 MB
// mock file.
//
// What changed is found by diffing the mock against its capture tag by tag.
// Each change is widened to its nearest meaningful element (a whole card
// rather than one changed word), and an element that holds another is kept
// instead of both.
import { diffArrays } from "diff";
import { topRules, selectorClasses } from "./ds-parts.js";

// A component bigger than this is cut back to the changed element itself.
const MAX_COMPONENT = 30000;
// Smaller than this, a changed element is widened to its parent for context.
const MIN_COMPONENT = 200;
// A class named by more than this share of the page's rules is a scope
// marker, not a component (see ds-parts.js).
const SCOPE_SHARE = 0.08;
const INLINE = new Set(["span", "a", "b", "i", "u", "em", "strong", "small", "label", "img", "svg", "path", "g", "use", "br", "font", "sup", "sub", "code", "abbr", "td", "th", "tr", "li", "option"]);
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const TOKEN = /<!--[\s\S]*?-->|<(script|style)\b(?:"[^"]*"|'[^']*'|[^'">])*>[\s\S]*?<\/\1\s*>|<\/?[a-zA-Z](?:"[^"]*"|'[^']*'|[^'">])*>|[^<]+|</g;

// What only the mock needs (screen switching, its landmarks, a screen's
// hidden flag) is left out of the comparison, so wiring a nav item to a new
// screen doesn't count as changing it.
const normal = (t) => (t.startsWith("<") && !isRaw(t)
  ? t.replace(/\son[a-z]+="[^"]*"/g, "").replace(/\sdata-pb-[\w-]+(="[^"]*")?/g, "").replace(/\shidden(="[^"]*")?(?=[\s/>])/g, "")
  : t);

function tokenize(html) {
  const tokens = [];
  for (const m of html.matchAll(TOKEN)) tokens.push({ text: m[0], start: m.index, key: normal(m[0]) });
  return tokens;
}

const tagName = (t) => (/^<\/?([a-zA-Z][\w:-]*)/.exec(t) || [])[1]?.toLowerCase();
const isRaw = (t) => /^<(script|style)\b/i.test(t) || t.startsWith("<!--");
const isOpen = (t) => /^<[a-zA-Z]/.test(t) && !isRaw(t);
const isClose = (t) => t.startsWith("</");

// Every element's token span, its parent, and its depth.
function elements(tokens) {
  const els = [];
  const stack = [];
  tokens.forEach((tok, i) => {
    const t = tok.text;
    if (isOpen(t)) {
      const name = tagName(t);
      const el = { name, open: i, close: i, parent: stack.length ? stack[stack.length - 1] : -1, depth: stack.length, tag: t };
      els.push(el);
      if (!VOID.has(name) && !/\/>$/.test(t)) stack.push(els.length - 1);
    } else if (isClose(t)) {
      const name = tagName(t);
      for (let k = stack.length - 1; k >= 0; k--) {
        if (els[stack[k]].name === name) {
          for (let j = stack.length - 1; j >= k; j--) els[stack[j]].close = i;
          stack.length = k;
          break;
        }
      }
    }
  });
  for (const k of stack) els[k].close = tokens.length - 1;
  return els;
}

const span = (tokens, el) => [tokens[el.open].start, tokens[el.close].start + tokens[el.close].text.length];
const markupOf = (html, tokens, el) => html.slice(...span(tokens, el));
const isTextual = (t) => !t.startsWith("<") && t.trim();

// Tags only, opened and closed in a different count: a wrapper put around
// existing content (a screen section), not new content.
function isWrapperOnly(texts) {
  if (texts.some(isTextual)) return false;
  let depth = 0;
  for (const t of texts) {
    if (isOpen(t) && !VOID.has(tagName(t)) && !/\/>$/.test(t)) depth++;
    else if (isClose(t)) depth--;
  }
  return depth !== 0;
}

function classesIn(markup) {
  return new Set([...markup.matchAll(/class="([^"]*)"/g)].flatMap((m) => m[1].split(/\s+/)).filter(Boolean));
}

function pageCss(html) {
  let css = "";
  for (const m of html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)) css += `${m[1]}\n`;
  return css;
}

// The page's rules, each with the classes its selector names; @media and
// @supports keep their inner rules grouped.
function parseRules(css) {
  const rules = [];
  for (const text of topRules(css)) {
    if (/^@(font-face|import|charset)/.test(text)) continue;
    const km = text.match(/^@(?:-webkit-)?keyframes\s+([\w-]+)/);
    if (km) { rules.push({ kind: "keyframes", name: km[1], text }); continue; }
    if (/^@(media|supports|layer|container)/.test(text)) {
      const brace = text.indexOf("{");
      const inner = topRules(text.slice(brace + 1, text.lastIndexOf("}"))).filter((r) => r.includes("{")).map((r) => ({ text: r, classes: selectorClasses(r.slice(0, r.indexOf("{"))) }));
      rules.push({ kind: "group", head: text.slice(0, brace).trim(), inner });
      continue;
    }
    if (text.includes("{")) rules.push({ kind: "rule", text, classes: selectorClasses(text.slice(0, text.indexOf("{"))) });
  }
  const freq = new Map();
  const count = (set) => set.forEach((c) => freq.set(c, (freq.get(c) || 0) + 1));
  let total = 0;
  for (const r of rules) {
    if (r.kind === "rule") { count(r.classes); total++; }
    if (r.kind === "group") r.inner.forEach((x) => { count(x.classes); total++; });
  }
  return { rules, freq, total };
}

// Every rule naming a class the markup uses, the keyframes they animate
// with, and the values of the CSS variables they read.
function cssForComponent(markup, parsed, css, ancestorClasses) {
  const own = classesIn(markup);
  const used = [...own].filter((c) => (parsed.freq.get(c) || 0) <= parsed.total * SCOPE_SHARE);
  const want = new Set(used);
  // A rule applies when one of its selectors names a class of the component
  // and every class it names is on the component or above it: MUI scopes
  // rules to a parent part (".MuiTypography-root:where(.css-x .MuiCardHeader-title)").
  const present = new Set([...own, ...ancestorClasses]);
  const applies = (text) => text.slice(0, text.indexOf("{")).split(",").some((sel) => {
    const cls = selectorClasses(sel);
    return [...cls].some((c) => want.has(c)) && [...cls].every((c) => present.has(c));
  });
  const hits = (classes, text) => [...classes].some((c) => want.has(c)) && applies(text);
  const kept = [];
  for (const r of parsed.rules) {
    if (r.kind === "rule" && hits(r.classes, r.text)) kept.push(r.text);
    if (r.kind === "group") {
      const sub = r.inner.filter((x) => hits(x.classes, x.text));
      if (sub.length) kept.push(`${r.head} {\n${sub.map((x) => `  ${x.text}`).join("\n")}\n}`);
    }
  }
  const body = kept.join("\n");
  const anims = new Set([...body.matchAll(/animation(?:-name)?\s*:\s*([\w-]+)/g)].map((m) => m[1]));
  const frames = parsed.rules.filter((r) => r.kind === "keyframes" && anims.has(r.name)).map((r) => r.text);
  // Design variables: the value each one read here has on the page.
  const vars = [];
  const seen = new Set();
  for (const m of body.matchAll(/var\(\s*(--[\w-]+)/g)) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    const def = new RegExp(`${m[1].replace(/[-]/g, "\\-")}\\s*:\\s*([^;}]+)`).exec(css);
    if (def) vars.push(`  ${m[1]}: ${def[1].trim()};`);
  }
  return [vars.length ? `/* Design variables these rules read, with the page's values */\n:root {\n${vars.join("\n")}\n}` : "", body, ...frames].filter(Boolean).join("\n\n");
}

const plain = (s) => s.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

function nameFor(markup, i, addedText) {
  const screen = /^<section\b[^>]*data-pb-screen="([^"]*)"/.exec(markup);
  if (screen) return screen[1];
  if (addedText) return addedText.slice(0, 40);
  const heading = /<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i.exec(markup);
  const text = (heading ? heading[1] : markup).replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 40) : `Component ${i + 1}`;
}

const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "component";

// Where a component sits: its nearest few ancestors, by tag and first class.
function whereIs(els, el) {
  const parts = [];
  for (let p = el.parent; p >= 0 && parts.length < 4; p = els[p].parent) {
    const e = els[p];
    if (e.name === "body" || e.name === "html") break;
    const cls = (/class="([^"\s]*)/.exec(e.tag) || [])[1];
    const screen = (/data-pb-screen="([^"]*)"/.exec(e.tag) || [])[1];
    parts.unshift(screen ? `screen "${screen}"` : `${e.name}${cls ? `.${cls}` : ""}`);
  }
  return parts.join(" > ") || "page";
}

// Strip what only the mock needs: a screen's hidden flag and the scripts
// that switch screens.
const cleanMarkup = (m) => m.replace(/^(<section\b[^>]*?)\shidden(="[^"]*")?/, "$1").replace(/\son[a-z]+="[^"]*"/g, "")
  .replace(/\sdata-pb-(?!screen)[\w-]+(="[^"]*")?/g, "").replace(/<style\b[^>]*>[\s\S]*?<\/style>\s*/gi, "");

export function changedComponents(originalHtml, workingHtml) {
  if (originalHtml === workingHtml) return [];
  const a = tokenize(originalHtml);
  const b = tokenize(workingHtml);
  // Trim the shared start and end first: the diff then runs on the edited
  // middle only.
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre].key === b[pre].key) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf].key === b[b.length - 1 - suf].key) suf++;
  const parts = diffArrays(a.slice(pre, a.length - suf).map((t) => t.key), b.slice(pre, b.length - suf).map((t) => t.key));

  // Changes as token ranges in the working copy, plus which working tokens
  // are new and where each kept one was in the original.
  const hunks = [];
  const inserted = new Set();
  const toOriginal = new Map();
  let ia = pre;
  let ib = pre;
  for (let k = 0; k < pre; k++) toOriginal.set(k, k);
  let pending = null;
  for (const p of parts) {
    if (!p.added && !p.removed) {
      if (pending) { hunks.push(pending); pending = null; }
      for (let k = 0; k < p.count; k++) toOriginal.set(ib + k, ia + k);
      ia += p.count;
      ib += p.count;
    } else {
      pending = pending || { from: ib, to: ib, removed: [], added: [] };
      if (p.removed) { pending.removed.push(...p.value); ia += p.count; }
      if (p.added) {
        pending.added.push(...p.value);
        for (let k = 0; k < p.count; k++) inserted.add(ib + k);
        ib += p.count;
        pending.to = ib;
      }
    }
  }
  if (pending) hunks.push(pending);
  for (let k = 0; k < suf; k++) toOriginal.set(b.length - suf + k, a.length - suf + k);

  const els = elements(b);
  const aEls = elements(a);
  const picked = new Map();
  for (const h of hunks) {
    const texts = [...h.removed, ...h.added];
    if (texts.every(isRaw)) continue; // stylesheet or script changes: their rules come with the components
    if (!h.removed.length && isWrapperOnly(h.added)) continue;
    if (!h.added.length && h.removed.every((t) => !isTextual(t)) && isWrapperOnly(h.removed)) continue;
    // An insertion can start by closing a wrapper and end by opening one
    // (a new screen added right after the old screen's section closes):
    // only the balanced middle is new content.
    let from = h.from;
    let end = h.to;
    if (!h.removed.length) {
      while (from < end && (isClose(b[from].text) || !b[from].text.trim())) from++;
      let depth = 0;
      let lastBalanced = from;
      for (let t = from; t < end; t++) {
        const x = b[t].text;
        if (isOpen(x) && !VOID.has(tagName(x)) && !/\/>$/.test(x)) depth++;
        else if (isClose(x)) depth--;
        if (depth === 0) lastBalanced = t + 1;
        if (depth < 0) break;
      }
      end = lastBalanced;
      if (end <= from) continue;
    }
    const to = Math.max(end - 1, from);
    // Innermost element holding the whole change.
    let best = -1;
    els.forEach((el, k) => {
      if (el.open <= from && el.close >= to && (best < 0 || el.depth > els[best].depth)) best = k;
    });
    if (best < 0) continue;
    let k = best;
    const len = (x) => span(b, els[x]).reduce((s, e, j) => (j ? e - s : s));
    while (els[k].parent >= 0 && (INLINE.has(els[k].name) || len(k) < MIN_COMPONENT) && !["body", "html"].includes(els[els[k].parent].name) && len(els[k].parent) <= MAX_COMPONENT) k = els[k].parent;
    // Named after what the change added, not the first text in the element.
    const added = plain(h.added.filter((t) => !isRaw(t)).join(" "));
    if (!picked.has(k) || (!picked.get(k) && added)) picked.set(k, added);
  }
  // An element inside another picked one is covered by it.
  const keys = [...picked.keys()].filter((k) => {
    for (let p = els[k].parent; p >= 0; p = els[p].parent) if (picked.has(p)) return false;
    return true;
  }).sort((x, y) => els[x].open - els[y].open);

  const css = pageCss(workingHtml);
  const parsed = parseRules(css);
  const styled = new Set(parsed.rules.flatMap((r) => (r.kind === "rule" ? [...r.classes] : r.kind === "group" ? r.inner.flatMap((x) => [...x.classes]) : [])));
  const out = keys.map((k, i) => {
    const el = els[k];
    const markup = markupOf(workingHtml, b, el);
    let isNew = true;
    for (let t = el.open; t <= el.close; t++) if (!inserted.has(t)) { isNew = false; break; }
    // The same element as captured, when both its ends were kept.
    let before = null;
    const oa = toOriginal.get(el.open);
    const oc = toOriginal.get(el.close);
    if (!isNew && oa != null && oc != null) {
      const orig = aEls.find((e) => e.open === oa && e.close === oc);
      if (orig) before = markupOf(originalHtml, a, orig);
    }
    const ancestorClasses = new Set();
    for (let p = el.parent; p >= 0; p = els[p].parent) classesIn(els[p].tag).forEach((c) => ancestorClasses.add(c));
    const name = nameFor(markup, i, picked.get(k));
    return {
      name,
      file: `${String(i + 1).padStart(2, "0")}-${slugify(name)}`,
      status: isNew ? "new" : "changed",
      where: whereIs(els, el),
      html: cleanMarkup(markup),
      before,
      css: cssForComponent(markup, parsed, css, ancestorClasses),
      // Classes no rule on the page styles: a typo, or a part copied from
      // another page whose CSS didn't come along.
      // Judged per element: libraries pair a name class that has no rule
      // (sc-..., MuiButton-root) with the class that carries the styles.
      unstyled: [...new Set([...markup.matchAll(/class="([^"]*)"/g)].map((m) => m[1].split(/\s+/).filter(Boolean)).filter((cls) => cls.length && !cls.some((c) => styled.has(c))).flat())],
      element: el.name,
    };
  });
  // Two components with one name (a new screen and the nav item opening it):
  // say which is which.
  const counts = new Map();
  out.forEach((c) => counts.set(c.name, (counts.get(c.name) || 0) + 1));
  out.forEach((c, i) => {
    if (counts.get(c.name) > 1 && !/^<section\b[^>]*data-pb-screen/.test(c.html)) {
      c.name = `${c.name} (${c.element === "button" || c.element === "a" || c.element === "li" ? "nav item" : c.element})`;
      c.file = `${String(i + 1).padStart(2, "0")}-${slugify(c.name)}`;
    }
  });
  return out;
}

export function componentsIndex(components) {
  const lines = [
    "# Components",
    "",
    "Every new or changed component in the mock, each with its markup (`.html`) and exactly the CSS that styles it (`.css`): the page's own rules for the classes the markup uses, with the design variables they read. Class names are the product's real ones. Changed components also carry the markup as captured (`.before.html`).",
    "",
    "| # | Component | Status | Where | Files |",
    "| --- | --- | --- | --- | --- |",
  ];
  components.forEach((c, i) => {
    const files = [`\`${c.file}.html\``, `\`${c.file}.css\``, c.before ? `\`${c.file}.before.html\`` : null].filter(Boolean).join(", ");
    lines.push(`| ${i + 1} | ${c.name.replace(/\|/g, "\\|")} | ${c.status} | ${c.where.replace(/\|/g, "\\|")} | ${files} |`);
  });
  const unstyled = components.filter((c) => c.unstyled.length);
  if (unstyled.length) {
    lines.push("", "## Classes with no rule on this page", "", "No rule on the captured page styles these classes. Check them against the design system before building:", "");
    for (const c of unstyled) lines.push(`- ${c.name}: ${c.unstyled.map((x) => `\`${x}\``).join(", ")}`);
  }
  lines.push("", "Rules that style elements by tag alone (no class) aren't listed per component: the page's base styles are in DESIGN.md.", "");
  return lines.join("\n");
}
