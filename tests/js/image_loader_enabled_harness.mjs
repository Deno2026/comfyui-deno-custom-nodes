import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const noop = () => {};

// Run the registered production extensions with only browser/ComfyUI boundaries faked.
class FakeEventTarget {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, callback) {
    const entries = this.listeners.get(type) || [];
    entries.push(callback);
    this.listeners.set(type, entries);
  }
  removeEventListener(type, callback) {
    this.listeners.set(type, (this.listeners.get(type) || []).filter((entry) => entry !== callback));
  }
  dispatch(type, options = {}) {
    const event = {
      type, target: this, button: 0, clientX: 0, clientY: 0, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation: noop, stopImmediatePropagation: noop,
      dataTransfer: { setData: noop }, ...options,
    };
    this[`on${type}`]?.(event);
    for (const callback of [...(this.listeners.get(type) || [])]) callback(event);
    return event;
  }
}

function matches(element, selector) {
  const attribute = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector);
  if (attribute) {
    const [_, name, expected] = attribute;
    const value = element.getAttribute(name);
    return value !== null && (expected === undefined || value === expected);
  }
  return element.tagName === selector.toUpperCase();
}

class FakeElement extends FakeEventTarget {
  constructor(tag, document) {
    super();
    this.tagName = tag.toUpperCase();
    this.ownerDocument = document;
    this.children = [];
    this.parentElement = null;
    this.style = { cssText: "" };
    this.dataset = {};
    this.attributes = new Map();
    this.textContent = "";
    this.clientWidth = this.offsetWidth = 120;
    this.clientHeight = this.offsetHeight = 100;
    this.scrollTop = 0;
  }
  append(...children) { for (const child of children) this.appendChild(child); }
  appendChild(child) { return this.insertBefore(child, null); }
  insertBefore(child, reference) {
    if (child === reference) return child;
    child.remove();
    const index = reference === null ? this.children.length : this.children.indexOf(reference);
    assert.ok(index >= 0, "insertBefore reference must belong to its parent");
    this.children.splice(index, 0, child);
    child.parentElement = this;
    return child;
  }
  replaceChildren(...children) {
    for (const child of [...this.children]) child.remove();
    this.append(...children);
  }
  remove() {
    if (!this.parentElement) return;
    const siblings = this.parentElement.children;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentElement = null;
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) {
    if (name.startsWith("data-")) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      return Object.hasOwn(this.dataset, key) ? String(this.dataset[key]) : null;
    }
    return this.attributes.get(name) ?? null;
  }
  querySelectorAll(selector) {
    return this.children.flatMap((child) => [
      ...(matches(child, selector) ? [child] : []), ...child.querySelectorAll(selector),
    ]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  contains(target) { return target === this || this.children.some((child) => child.contains(target)); }
  focus() {}
  click() { return this.dispatch("click"); }
  getBoundingClientRect() { return { left: 0, top: 0, width: 120, height: 100 }; }
  get nextSibling() {
    const siblings = this.parentElement?.children || [];
    return siblings[siblings.indexOf(this) + 1] || null;
  }
  get firstElementChild() { return this.children[0] || null; }
  get isConnected() { return this === this.ownerDocument.body || Boolean(this.parentElement?.isConnected); }
}

class FakeDocument extends FakeEventTarget {
  constructor() { super(); this.body = new FakeElement("body", this); }
  createElement(tag) { return new FakeElement(tag, this); }
}

const cases = [
  { name: "standard", nodeType: "DenoMultiImageLoader", script: "deno_extra_nodes.js" },
  { name: "H3", nodeType: "DenoMiniMaxH3ReferenceImageLoader", script: "deno_extra_nodes.js" },
  { name: "Advanced", nodeType: "DenoAdvancedImageSourceLoader", script: "deno_advanced_image_source_loader.js" },
];

async function createRuntime(spec, { uploads = false } = {}) {
  const timers = new Map();
  const frames = new Map();
  let timerId = 0;
  let now = 1_000;
  const document = new FakeDocument();
  const window = new FakeEventTarget();
  const notifications = [];
  const measuredPaths = [];
  const uploadRequests = [];
  const sequencer = { id: 2, type: "DenoLTXSequencer", _syncImageCount: (count) => notifications.push(count) };
  const graph = {
    links: { 1: { target_id: 2 } }, getNodeById: () => sequencer, setDirtyCanvas: noop,
  };
  const extensions = [];
  const context = {
    console, URL, URLSearchParams, AbortController,
    Date: class extends Date { static now() { return now; } },
    document, window,
    app: { graph, canvas: { canvas: new FakeEventTarget(), selected_nodes: {} },
      registerExtension: (extension) => extensions.push(extension) },
    api: { apiURL: (value) => value },
    Image: class {
      set src(value) {
        const filename = new URL(value, "http://localhost").searchParams.get("filename");
        measuredPaths.push(filename);
        [this.naturalWidth, this.naturalHeight] = filename === "b.png" ? [640, 1280] : [1280, 640];
        this.onload?.();
      }
    },
    setTimeout(callback) { const id = ++timerId; timers.set(id, callback); return id; },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame(callback) { const id = ++timerId; frames.set(id, callback); return id; },
    cancelAnimationFrame(id) { frames.delete(id); },
    getComputedStyle: () => ({ width: "120px" }),
  };
  if (uploads) {
    // Only ComfyUI's upload route is faked; like the real server it keeps the plain name.
    context.FormData = class {
      constructor() { this.fields = new Map(); }
      append(key, value) { this.fields.set(key, value); }
    };
    context.api.fetchApi = async (route, options = {}) => {
      assert.equal(route, "/upload/image", "image loaders upload only through ComfyUI's image upload route");
      const file = options.body.fields.get("image");
      uploadRequests.push(file.name);
      return { status: 200, ok: true, async json() { return { name: file.name, subfolder: "", type: "input" }; } };
    };
  }
  Object.assign(window, { setTimeout: context.setTimeout, clearTimeout: context.clearTimeout });
  // The loaders import the shared missing-file notice; this harness strips imports,
  // so the module runs first in the same context with its exports as plain functions.
  const noticeFile = path.join(repoRoot, "web/js/deno_missing_image_notice.js");
  vm.runInNewContext(fs.readFileSync(noticeFile, "utf8").replace(/^export /gm, ""), context, { filename: noticeFile });
  const filename = path.join(repoRoot, "web/js", spec.script);
  const source = fs.readFileSync(filename, "utf8").replace(/^import .*;\r?\n/gm, "");
  vm.runInNewContext(source, context, { filename });

  class LoaderNode {
    constructor(paths, disabled, withDisabledWidget) {
      this.id = 1;
      this.type = spec.nodeType;
      this.comfyClass = spec.nodeType;
      this.size = [520, 620];
      this.resizeCalls = 0;
      this.properties = {};
      this.graph = graph;
      this.outputs = [{ links: [1] }];
      this.widgets = [
        { name: "image_paths", value: paths.join("\n") },
        { name: "mode", value: "Keep Input Ratio" },
        { name: "ratio_preset", value: "16:9" },
        { name: "megapixels", value: 1 },
        { name: "divisible_by", value: 32 },
        { name: "width", value: 1024 },
        { name: "height", value: 1024 },
      ];
      if (withDisabledWidget) this.widgets.push({ name: "disabled_image_paths", value: disabled.join("\n") });
      this.initialWidgets = [...this.widgets];
    }
    setDirtyCanvas() {}
    setSize(size) { this.size = Array.from(size); this.resizeCalls += 1; this.onResize?.(this.size); }
    computeSize() {
      // Match the native layout boundary: output rows plus visible widget minima.
      let height = Math.max(1, this.outputs.length) * 20 + 14;
      for (const widget of this.widgets) {
        if (widget.hidden || widget.options?.hidden) continue;
        height += (widget.computeSize?.(this.size[0])?.[1] ?? widget.options?.getMinHeight?.() ?? 20) + 4;
      }
      return [this.size[0], height];
    }
    addOutput(name, type) {
      this.outputs.push({ name, type, links: [] });
      // Current LiteGraph adds a slot by expanding to its new minimum immediately.
      const [width, height] = this.computeSize();
      this.setSize([Math.max(this.size[0], width), Math.max(this.size[1], height)]);
    }
    removeOutput(slot) { this.outputs.splice(slot, 1); }
    addDOMWidget(name, type, element, options) {
      this.panel = element;
      document.body.appendChild(element);
      const widget = { name, type, element, options };
      this.widgets.push(widget);
      return widget;
    }
  }
  for (const extension of extensions) await extension.beforeRegisterNodeDef?.(LoaderNode, { name: spec.nodeType });

  async function flush() {
    for (let pass = 0; pass < 8; pass += 1) {
      const callbacks = [...timers.values(), ...frames.values()];
      timers.clear(); frames.clear();
      for (const callback of callbacks) callback();
      await Promise.resolve();
    }
    now += 500;
  }
  async function create(paths, disabled = [], withDisabledWidget = true) {
    const node = new LoaderNode(paths, disabled, withDisabledWidget);
    node.onNodeCreated();
    await flush();
    assert.deepEqual(node.widgets.slice(0, node.initialWidgets.length), node.initialWidgets,
      `${spec.name}: hiding fields must preserve every serialized widget slot`);
    return node;
  }
  return { create, flush, notifications, measuredPaths, uploadRequests };
}

const widget = (node, name) => node.widgets.find((entry) => entry.name === name);
const cards = (node) => node.panel.querySelectorAll("[data-path]");
const card = (node, path) => cards(node).find((entry) => entry.dataset.path === path);
const savedPaths = (node, name = "image_paths") => String(widget(node, name)?.value || "").split("\n").filter(Boolean);

// The audio rows must add native node space rather than borrowing gallery space.
// Keep browser geometry outside this harness; sectionHeight is the observer boundary.
const h3LayoutRuntime = await createRuntime(cases.find((spec) => spec.name === "H3"));
const h3Layout = await h3LayoutRuntime.create([]);
const panelMinimum = () => widget(h3Layout, "loader_panel").options.getMinHeight();
assert.equal(panelMinimum(), 332, "H3 without open audio retains the image panel minimum");
assert.equal(typeof h3Layout.__denoUpdateLoaderAudioHeight, "function", "H3 must synchronize measured audio space");
h3Layout.__denoUpdateLoaderAudioHeight(33, { reset: true });
const savedInitialHeight = h3Layout.size[1];
const initialFloor = h3Layout.computeSize()[1];
h3Layout.__denoUpdateLoaderAudioHeight(160);
assert.equal(panelMinimum(), 459, "one audio row adds its whole measured section above the collapsed header");
assert.equal(h3Layout.size[1] - savedInitialHeight, h3Layout.computeSize()[1] - initialFloor,
  "audio growth preserves the existing gallery and user surplus");
const oneRowHeight = h3Layout.size[1];
h3Layout.__denoUpdateLoaderAudioHeight(229);
assert.equal(h3Layout.size[1] - oneRowHeight, 69, "a second row adds its full row and gap");
h3Layout.__denoUpdateLoaderAudioHeight(298);
const threeRowsHeight = h3Layout.size[1];
const stableResizeCalls = h3Layout.resizeCalls;
for (let pass = 0; pass < 4; pass += 1) h3Layout.__denoUpdateLoaderAudioHeight(298);
assert.equal(h3Layout.size[1], threeRowsHeight, "unchanged metadata, playback and reorder must not accumulate height");
assert.equal(h3Layout.resizeCalls, stableResizeCalls, "an unchanged section must not trigger resize feedback");
h3Layout.__denoUpdateLoaderAudioHeight(160);
assert.equal(h3Layout.size[1], oneRowHeight, "removing rows gives back their space");
h3Layout.__denoUpdateLoaderAudioHeight(33);
assert.equal(h3Layout.size[1], savedInitialHeight, "closing or clearing audio restores the prior height");

// User width and extra height survive an add/remove round trip.
h3Layout.setSize([710, savedInitialHeight + 180]);
h3Layout.__denoUpdateLoaderAudioHeight(298);
assert.equal(h3Layout.size[0], 710, "audio growth preserves a user-selected width");
h3Layout.__denoUpdateLoaderAudioHeight(33);
assert.deepEqual(h3Layout.size, [710, savedInitialHeight + 180], "manual surplus survives audio collapse");

// Reusing a node for another saved workflow resets the previous delta baseline.
h3Layout.size = [430, 370];
h3Layout.__denoUpdateLoaderAudioHeight(298, { reset: true });
assert.equal(h3Layout.size[1], h3Layout.computeSize()[1], "old compact saved workflows grow only to the content floor");
const reopenedHeight = h3Layout.size[1];
h3Layout.__denoUpdateLoaderAudioHeight(298, { reset: true });
assert.equal(h3Layout.size[1], reopenedHeight, "reopening saved audio repeatedly must remain stable");
h3Layout.size = [430, reopenedHeight + 200];
h3Layout.__denoUpdateLoaderAudioHeight(298, { reset: true });
assert.equal(h3Layout.size[1], reopenedHeight + 200, "restore preserves larger saved manual heights");

// Native addOutput expands before the asynchronous audio observer fires.
h3Layout.__denoUpdateLoaderAudioHeight(33, { reset: true });
h3Layout.setSize([430, h3Layout.computeSize()[1]]);
h3Layout.__denoUpdateLoaderAudioHeight(33, { reset: true });
const beforeNativeAdd = [...h3Layout.size];
h3Layout.__denoBeginLoaderContentChange();
h3Layout.addOutput("audio_1", "AUDIO");
h3Layout.__denoUpdateLoaderAudioHeight(160);
assert.equal(h3Layout.size[1], h3Layout.computeSize()[1],
  "native output expansion must not be counted a second time as user surplus");
h3Layout.__denoBeginLoaderContentChange();
h3Layout.removeOutput(h3Layout.outputs.length - 1);
h3Layout.__denoUpdateLoaderAudioHeight(33);
assert.deepEqual(h3Layout.size, beforeNativeAdd, "adding and removing an audio output must return to the original floor");

// Several rows may be appended before the observer gets its next frame.
h3Layout.__denoBeginLoaderContentChange();
h3Layout.addOutput("audio_1", "AUDIO");
h3Layout.__denoBeginLoaderContentChange();
h3Layout.addOutput("audio_2", "AUDIO");
h3Layout.__denoUpdateLoaderAudioHeight(229);
assert.equal(h3Layout.size[1], h3Layout.computeSize()[1],
  "coalesced row additions retain the earliest pre-mutation height");
h3Layout.__denoBeginLoaderContentChange();
h3Layout.removeOutput(h3Layout.outputs.length - 1);
h3Layout.removeOutput(h3Layout.outputs.length - 1);
h3Layout.__denoUpdateLoaderAudioHeight(33);
assert.deepEqual(h3Layout.size, beforeNativeAdd, "batched additions and clear return to the original floor");
h3Layout.onRemoved?.();

function assertCards(node, expectedPaths, expectedIndices, label) {
  const visible = cards(node);
  assert.deepEqual(visible.map((entry) => entry.dataset.path), expectedPaths, `${label}: source order`);
  assert.deepEqual(visible.map((entry) => entry.querySelector("[data-deno-output-index]")?.textContent),
    expectedIndices, `${label}: enabled cards must have contiguous output numbers`);
  for (const [index, entry] of visible.entries()) {
    const disabled = expectedIndices[index] === "";
    assert.equal(entry.dataset.denoDisabled, String(disabled), `${label}: disabled card state`);
    assert.equal(entry.getAttribute("aria-pressed"), String(!disabled), `${label}: accessible enabled state`);
    const badge = entry.querySelector("[data-deno-output-index]");
    assert.ok(badge, `${label}: output index badge exists`);
    assert.equal(badge.style.display === "none" || badge.hidden === true, disabled, `${label}: disabled number is hidden`);
    const pill = entry.querySelector("[data-deno-disabled-pill]");
    assert.ok(pill, `${label}: disabled label exists`);
    assert.equal(pill.style.display === "none", !disabled, `${label}: disabled label visibility`);
  }
}

async function reorderBefore(runtime, node, sourcePath, targetPath) {
  const source = card(node, sourcePath);
  const target = card(node, targetPath);
  source.dispatch("dragstart");
  await runtime.flush();
  target.dispatch("dragover", { clientX: 0, clientY: 0 });
  source.dispatch("dragend");
  await runtime.flush();
}

for (const spec of cases) {
  const runtime = await createRuntime(spec);
  const node = await runtime.create(["a.png", "b.png", "c.png", "d.png"], ["b.png"]);
  const label = spec.name;
  if (label === "standard") {
    assert.equal(widget(node, "loader_panel").options.getMinHeight(), 332,
      "ordinary Multi Image Loader retains its fixed panel minimum");
    assert.deepEqual(node.size, [520, 620], "ordinary image loader preserves its existing saved/manual size");
  }
  assertCards(node, ["a.png", "b.png", "c.png", "d.png"], ["1", "", "2", "3"], `${label} initial`);
  assert.equal(widget(node, "disabled_image_paths").hidden, true, `${label}: saved disabled list must stay hidden`);
  if (label !== "Advanced") assert.equal(node._denoImageCount, 3, `${label}: only enabled sources count`);
  if (label === "standard") assert.equal(runtime.notifications.at(-1), 3);

  const originalCards = cards(node);
  card(node, "a.png").click();
  await runtime.flush();
  assert.deepEqual(cards(node), originalCards, `${label}: toggling must update existing cards in place`);
  assertCards(node, ["a.png", "b.png", "c.png", "d.png"], ["", "", "1", "2"], `${label} disable first`);
  assert.deepEqual(new Set(savedPaths(node, "disabled_image_paths")), new Set(["a.png", "b.png"]));
  if (label === "standard") assert.equal(runtime.notifications.at(-1), 2);

  card(node, "b.png").click();
  await runtime.flush();
  assertCards(node, ["a.png", "b.png", "c.png", "d.png"], ["", "1", "2", "3"], `${label} reenable middle`);
  if (label === "standard") {
    assert.equal(runtime.measuredPaths.at(-1), "b.png", "output size must use the first enabled source");
    assert.ok(node.__denoOutputImageSize.width < node.__denoOutputImageSize.height,
      "first enabled portrait reference must replace the disabled landscape size hint");
  }

  for (const imagePath of ["b.png", "c.png", "d.png"]) card(node, imagePath).click();
  await runtime.flush();
  assertCards(node, ["a.png", "b.png", "c.png", "d.png"], ["", "", "", ""], `${label} all disabled`);
  assert.ok(node.panel.children[0].children.some((element) => /0\s*\/\s*4.*enabled/.test(element.textContent)),
    `${label}: all-disabled count must be visible as zero enabled`);
  if (label !== "Advanced") assert.equal(node._denoImageCount, 0);
  if (label === "standard") assert.equal(runtime.notifications.at(-1), 0);
  if (label === "H3") assert.equal(runtime.notifications.length, 0, "H3 must not drive LTX sequencer counts");

  card(node, "a.png").click();
  card(node, "c.png").click();
  await runtime.flush();
  await reorderBefore(runtime, node, "c.png", "a.png");
  assertCards(node, ["c.png", "a.png", "b.png", "d.png"], ["1", "2", "", ""], `${label} reorder`);
  assert.deepEqual(savedPaths(node), ["c.png", "a.png", "b.png", "d.png"]);
  assert.deepEqual(new Set(savedPaths(node, "disabled_image_paths")), new Set(["b.png", "d.png"]));

  card(node, "b.png").querySelector("button").click();
  await runtime.flush();
  assertCards(node, ["c.png", "a.png", "d.png"], ["1", "2", ""], `${label} remove disabled`);
  assert.deepEqual(savedPaths(node, "disabled_image_paths"), ["d.png"], "removal must prune disabled state");
  card(node, "c.png").querySelector("button").click();
  await runtime.flush();
  assertCards(node, ["a.png", "d.png"], ["1", ""], `${label} remove enabled`);

  const reopened = await runtime.create(savedPaths(node), savedPaths(node, "disabled_image_paths"));
  assertCards(reopened, ["a.png", "d.png"], ["1", ""], `${label} save/reopen`);
  if (label !== "Advanced") {
    widget(reopened, "image_paths").value = "x.png\ny.png";
    widget(reopened, "disabled_image_paths").value = "x.png";
    reopened.onDrawBackground?.();
    await runtime.flush();
    assertCards(reopened, ["x.png", "y.png"], ["", "1"], `${label} same-count replacement`);
    widget(reopened, "disabled_image_paths").value = "y.png";
    reopened.onDrawBackground?.();
    await runtime.flush();
    assertCards(reopened, ["x.png", "y.png"], ["1", ""], `${label} same-count enabled swap`);
    widget(reopened, "image_paths").value = "y.png\nx.png";
    reopened.onDrawBackground?.();
    await runtime.flush();
    assertCards(reopened, ["y.png", "x.png"], ["", "1"], `${label} same-count restored order`);
  }

  node.panel.querySelectorAll("button").find((button) => button.textContent === "Clear").click();
  await runtime.flush();
  assert.deepEqual(cards(node), [], `${label}: clear must remove all cards`);
  assert.deepEqual(savedPaths(node), []);
  assert.deepEqual(savedPaths(node, "disabled_image_paths"), [], `${label}: clear must remove disabled paths`);

  const oldWorkflow = await runtime.create(["legacy-one.png", "legacy-two.png"], [], false);
  assertCards(oldWorkflow, ["legacy-one.png", "legacy-two.png"], ["1", "2"], `${label} legacy workflow`);
  if (label === "Advanced") {
    const sourceUrl = "https://images.example.com/image?sig=a%2Bb&expires=5";
    const quotedPath = '"C:\\Images\\a.png"';
    const previewNode = await runtime.create([sourceUrl, "/external/image.png", "a.png", quotedPath], [sourceUrl]);
    const previousValues = previewNode.widgets.map((entry) => entry.value);
    for (const retired of [sourceUrl, "/external/image.png", quotedPath]) {
      assert.equal(card(previewNode, retired).querySelector("img"), null,
        "Legacy sources must not create any image request");
      assert.match(card(previewNode, retired).children[0].textContent, /Upload required/);
      assert.match(card(previewNode, retired).children[0].title, /Upload/);
    }
    const originalImage = card(previewNode, "a.png").querySelector("img");
    previewNode.panel.querySelectorAll("button").find((button) => button.textContent === "Refresh previews").click();
    await runtime.flush();
    assert.deepEqual(previewNode.widgets.map((entry) => entry.value), previousValues,
      "Refresh must preserve legacy source order, settings and enabled state");
    assertCards(previewNode, [sourceUrl, "/external/image.png", "a.png", quotedPath], ["", "1", "2", "3"], "Advanced refresh previews");
    const retryImage = card(previewNode, "a.png").querySelector("img");
    assert.notEqual(retryImage.src, originalImage.src);
    assert.equal(card(previewNode, sourceUrl).querySelector("img"), null);
    const labels = previewNode.panel.querySelectorAll("button").map((button) => button.textContent);
    assert.ok(labels.includes("Upload Folder") && labels.includes("Input Path"));
    assert.ok(!labels.includes("External Folder") && !labels.includes("URL / Path"));
    previewNode.onRemoved?.();
  }
  for (const current of [node, reopened, oldWorkflow]) current.onRemoved?.();
}

// A different picture uploaded again under a name the page already showed must
// get a new thumbnail address, or the browser reuses its copy of the old picture
// while execution reads the new file. The saved path stays the plain name, and
// redraws keep the address so nothing downloads again.
for (const spec of cases) {
  const runtime = await createRuntime(spec, { uploads: true });
  const label = `${spec.name} same-name upload`;
  const node = await runtime.create(["kept.png"]);
  const thumb = (imagePath) => card(node, imagePath)?.querySelector("img")?.src || "";
  const fileInput = node.panel.querySelectorAll("input").find((input) => input.type === "file" && !input.webkitdirectory);
  assert.ok(fileInput, `${label}: the upload input exists`);
  const upload = async (name) => {
    await fileInput.onchange({ target: { files: [{ name }] } });
    await runtime.flush();
  };
  assert.doesNotMatch(thumb("kept.png"), /_deno_preview=/, `${label}: saved paths keep their plain address`);

  await upload("flower.png");
  const first = thumb("flower.png");
  assert.match(first, /filename=flower\.png/, `${label}: the card shows the uploaded file`);
  assert.match(first, /_deno_preview=/, `${label}: an upload gets a per-page preview version`);
  assert.deepEqual(savedPaths(node), ["kept.png", "flower.png"], `${label}: the saved path stays the plain name`);

  card(node, "kept.png").querySelector("button").click();
  await runtime.flush();
  assert.equal(thumb("flower.png"), first, `${label}: redrawing the cards reuses the same address`);

  card(node, "flower.png").querySelector("button").click();
  await runtime.flush();
  await upload("flower.png");
  const second = thumb("flower.png");
  assert.match(second, /_deno_preview=/, `${label}: the second upload is versioned too`);
  assert.notEqual(second, first, `${label}: uploading the same name again must request the new file`);
  assert.deepEqual(savedPaths(node), ["flower.png"], `${label}: the saved path stays the plain name`);
  assert.deepEqual(runtime.uploadRequests, ["flower.png", "flower.png"]);
  node.onRemoved?.();
}

// A workflow saved on another PC can name a picture this PC does not have. Once
// every preview address fails, the card says so and what to do instead of the
// browser's broken-image icon. The saved lists and output numbers stay as they are.
for (const spec of cases) {
  const runtime = await createRuntime(spec);
  const label = `${spec.name} missing file`;
  const saved = ["gone.png", "off.png", "kept.png", "scan.tif"];
  const node = await runtime.create(saved, ["off.png"]);
  const images = new Map(saved.map((imagePath) => [imagePath, card(node, imagePath).querySelector("img")]));
  const fail = (imagePath) => {
    const image = images.get(imagePath);
    for (let attempt = 0; image.onerror && attempt < 20; attempt += 1) image.onerror();
    assert.equal(image.onerror, null, `${label}: ${imagePath} stops retrying after the last address`);
  };
  const notice = (imagePath) => card(node, imagePath).querySelector("[data-deno-missing-image]");
  const words = (imagePath) => notice(imagePath)?.children.map((element) => element.textContent);
  const pillShown = (imagePath) => card(node, imagePath).querySelector("[data-deno-disabled-pill]").style.display !== "none";

  assert.equal(notice("gone.png"), null, `${label}: no notice while the preview may still load`);
  for (const imagePath of ["gone.png", "off.png", "scan.tif"]) fail(imagePath);
  await runtime.flush();

  assert.deepEqual(words("gone.png"), ["Missing file", "Re-add via Upload"], `${label}: names the problem and the next step`);
  assert.equal(notice("gone.png").dataset.denoMissingImage, "missing");
  assert.match(notice("gone.png").title, /gone\.png[\s\S]*input folder[\s\S]*Upload/, `${label}: the tooltip gives the file and the fix`);
  if (spec.name === "Advanced") {
    assert.equal(card(node, "gone.png").querySelector("img"), null, `${label}: the broken image is removed`);
  } else {
    assert.equal(images.get("gone.png").style.display, "none", `${label}: the broken image is hidden`);
    assert.equal(card(node, "gone.png").querySelector("img"), images.get("gone.png"),
      `${label}: the hidden image stays for state sync and the card menu`);
  }
  assert.deepEqual(words("off.png"), ["Missing file", "Disabled"], `${label}: a disabled missing card says Disabled`);
  assert.equal(pillShown("off.png"), false, `${label}: the Disabled pill does not cover the notice`);
  assert.deepEqual(words("scan.tif"), ["No preview", "TIFF"], `${label}: a TIFF the browser cannot draw is not called missing`);
  assert.equal(notice("scan.tif").dataset.denoMissingImage, "no-preview");
  assert.match(String(card(node, "gone.png").style.borderColor), /255,\s*150,\s*150/, `${label}: a missing file marks its card`);
  assert.doesNotMatch(String(card(node, "scan.tif").style.borderColor || ""), /255,\s*150,\s*150/,
    `${label}: an existing TIFF is not marked as a problem`);
  assert.equal(notice("kept.png"), null, `${label}: a loaded picture keeps its card as before`);

  card(node, "gone.png").click();
  await runtime.flush();
  assert.deepEqual(words("gone.png"), ["Missing file", "Disabled"], `${label}: disabling updates the notice`);
  assert.equal(pillShown("gone.png"), false, `${label}: disabling a missing card keeps the pill hidden`);
  card(node, "gone.png").click();
  await runtime.flush();
  assert.deepEqual(words("gone.png"), ["Missing file", "Re-add via Upload"], `${label}: re-enabling restores the next step`);
  assert.deepEqual(cards(node).map((entry) => entry.querySelector("[data-deno-output-index]")?.textContent),
    ["1", "", "2", "3"], `${label}: missing cards keep their output numbers`);
  assert.deepEqual(savedPaths(node), saved, `${label}: the saved list is unchanged`);
  assert.deepEqual(savedPaths(node, "disabled_image_paths"), ["off.png"], `${label}: the disabled list is unchanged`);
  node.onRemoved?.();
}

console.log("image_loader_enabled_harness passed");
