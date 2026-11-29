import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const scriptPath = path.join(repoRoot, "web/js/deno_late_node_types.js");
const source = fs.readFileSync(scriptPath, "utf8").replace(/^import .*;\r?\n/gm, "");

const warnings = [];
const disabled = [];
const extensions = [];
let hooks = null;

const context = {
    console: {
        ...console,
        warn(...args) {
            warnings.push(args.map(String).join(" "));
        },
    },
    app: {
        extensions,
        extensionManager: {
            setting: {
                get(id) {
                    return id === "Comfy.Extension.Disabled" ? [...disabled] : undefined;
                },
            },
        },
        registerExtension(extension) {
            extensions.push(extension);
        },
    },
    __DENO_LATE_NODE_TYPES_TEST_HOOK__(registered) {
        hooks = registered;
    },
};
context.globalThis = context;
vm.createContext(context);
vm.runInContext(source, context, { filename: scriptPath });

assert.ok(hooks, "late node type extension did not expose test hooks");
const central = extensions.find((extension) => extension.name === "Deno.LateNodeTypes");
assert.ok(central, "late node type extension was not registered");
assert.equal(typeof central.beforeRegisterNodeDef, "function");
assert.equal(typeof central.nodeCreated, "function");
assert.equal(typeof central.loadedGraphNode, "function");

// A DENO-style extension: wraps the prototype, set up runs from onNodeCreated.
const patchCalls = [];
const setupRuns = [];
const denoPanel = {
    name: "Deno.Panel",
    async beforeRegisterNodeDef(nodeType, nodeData) {
        patchCalls.push({ nodeType, nodeData });
        if (nodeData?.name !== "DenoPanelNode") {
            return;
        }
        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const result = onNodeCreated?.apply(this, arguments);
            setupRuns.push({ node: this, type: this.type });
            return result;
        };
        const configure = nodeType.prototype.configure;
        nodeType.prototype.configure = function (info) {
            this.restoredFrom = info?.widgets_values;
            return configure?.apply(this, arguments);
        };
    },
};
const disabledCalls = [];
const denoDisabled = {
    name: "Deno.Disabled",
    beforeRegisterNodeDef(nodeType) {
        disabledCalls.push(nodeType);
    },
};
const throwingCalls = [];
const denoThrows = {
    name: "Deno.Throws",
    beforeRegisterNodeDef(nodeType) {
        throwingCalls.push(nodeType);
        throw new Error("sync failure");
    },
};
const rejectingCalls = [];
const denoRejects = {
    name: "Deno.Rejects",
    async beforeRegisterNodeDef(nodeType) {
        rejectingCalls.push(nodeType);
        throw new Error("async failure");
    },
};
const otherCalls = [];
const otherPack = {
    name: "Other.Pack",
    beforeRegisterNodeDef(nodeType) {
        otherCalls.push(nodeType);
    },
};
extensions.push(denoPanel, denoDisabled, denoThrows, denoRejects, otherPack);
disabled.push("Deno.Disabled");

class BaseNode {
    constructor() {
        this.type = "";
        for (const extension of extensions) {
            extension.nodeCreated?.(this, context.app);
        }
    }
}

function makeNodeClass(name, { nodeData = { name }, comfyClass = name, parent = BaseNode } = {}) {
    const NodeClass = class extends parent {};
    if (comfyClass !== null) {
        NodeClass.comfyClass = comfyClass;
        NodeClass.prototype.comfyClass = comfyClass;
    }
    if (nodeData !== null) {
        NodeClass.nodeData = nodeData;
    }
    return NodeClass;
}

// Mirrors LiteGraph.createNode: the constructor runs the nodeCreated hooks,
// then the type is assigned and onNodeCreated is called.
function createNode(NodeClass, type) {
    const node = new NodeClass();
    node.type = type;
    node.onNodeCreated?.();
    return node;
}

async function registerNormally(NodeClass, rawDef) {
    // Like the ComfyUI frontend, one failing extension does not stop the others.
    for (const extension of extensions) {
        try {
            await extension.beforeRegisterNodeDef?.(NodeClass, rawDef, context.app);
        } catch {
            // ignored
        }
    }
}

async function flush() {
    await new Promise((resolve) => setImmediate(resolve));
}

// 1. Normal host: hooks run before any node exists, nothing is patched twice.
const NormalNode = makeNodeClass("DenoPanelNode");
const normalDef = { name: "DenoPanelNode" };
await registerNormally(NormalNode, normalDef);
await flush();
assert.equal(patchCalls.filter((call) => call.nodeType === NormalNode).length, 1);
const normalNode = createNode(NormalNode, "DenoPanelNode");
central.loadedGraphNode(normalNode, context.app);
createNode(NormalNode, "DenoPanelNode");
assert.equal(patchCalls.filter((call) => call.nodeType === NormalNode).length, 1, "normal class was patched again");
assert.equal(setupRuns.filter((run) => run.node.constructor === NormalNode).length, 2, "each normal node is set up once");
assert.equal(otherCalls.filter((nodeType) => nodeType === NormalNode).length, 1);

// 2. Late host: the class is registered without hooks and patched on first use.
const lateData = { name: "DenoPanelNode", category: "Deno/Test" };
const LateNode = makeNodeClass("DenoPanelNode", { nodeData: lateData });
const firstLate = createNode(LateNode, "DenoPanelNode");
await flush();
const latePatches = patchCalls.filter((call) => call.nodeType === LateNode);
assert.equal(latePatches.length, 1, "late class must be patched exactly once");
assert.equal(latePatches[0].nodeData, lateData, "late patch receives the class node data");
const firstLateRuns = setupRuns.filter((run) => run.node === firstLate);
assert.equal(firstLateRuns.length, 1, "the first late node is set up by its own onNodeCreated");
assert.equal(firstLateRuns[0].type, "DenoPanelNode", "late set up runs after the type is assigned");
assert.equal(otherCalls.includes(LateNode), false, "other packs' hooks are not called");
assert.equal(disabledCalls.includes(LateNode), false, "disabled DENO extensions are respected");
assert.equal(throwingCalls.filter((nodeType) => nodeType === LateNode).length, 1);
assert.equal(rejectingCalls.filter((nodeType) => nodeType === LateNode).length, 1);
assert.ok(warnings.some((line) => line.includes("Deno.Throws") && line.includes("DenoPanelNode")));
assert.ok(warnings.some((line) => line.includes("Deno.Rejects") && line.includes("DenoPanelNode")));

const secondLate = createNode(LateNode, "DenoPanelNode");
central.loadedGraphNode(secondLate, context.app);
secondLate.configure({ widgets_values: [1, 2] });
await flush();
assert.equal(patchCalls.filter((call) => call.nodeType === LateNode).length, 1, "late class was patched again");
assert.equal(setupRuns.filter((run) => run.node === secondLate).length, 1);
assert.deepEqual(secondLate.restoredFrom, [1, 2], "configure wrapper is active for loaded nodes");

// 3. Subclasses of handled classes inherit the patched methods and are skipped.
const NormalChild = makeNodeClass("DenoPanelNode", { parent: NormalNode });
const LateChild = makeNodeClass("DenoPanelNode", { parent: LateNode });
const normalChild = createNode(NormalChild, "DenoPanelNode");
const lateChild = createNode(LateChild, "DenoPanelNode");
assert.equal(patchCalls.some((call) => call.nodeType === NormalChild || call.nodeType === LateChild), false);
assert.equal(setupRuns.filter((run) => run.node === normalChild || run.node === lateChild).length, 2);

// 4. Classes without a reliable identity are left alone.
const Anonymous = makeNodeClass("Anonymous", { nodeData: null, comfyClass: null });
const Mismatch = makeNodeClass("DenoPanelNode", { comfyClass: "SomethingElse" });
assert.equal(hooks.applyLateNodeType(createNode(Anonymous, "Anonymous"), context.app), 0);
assert.equal(hooks.applyLateNodeType(createNode(Mismatch, "DenoPanelNode"), context.app), 0);
assert.equal(hooks.applyLateNodeType(null, context.app), 0);
assert.equal(patchCalls.some((call) => call.nodeType === Anonymous || call.nodeType === Mismatch), false);

// 5. A second copy of this file shares the records and does not patch again.
// Each module has its own scope in the browser; mirror that for the copy.
vm.runInContext(`(function () {
${source}
})();`, context, { filename: `${scriptPath}#copy` });
const copies = extensions.filter((extension) => extension.name === "Deno.LateNodeTypes");
assert.equal(copies.length, 2);
const SharedLate = makeNodeClass("DenoPanelNode");
const sharedNode = createNode(SharedLate, "DenoPanelNode");
await flush();
assert.equal(patchCalls.filter((call) => call.nodeType === SharedLate).length, 1, "two copies patched the class twice");
assert.equal(setupRuns.filter((run) => run.node === sharedNode).length, 1);

// A class hooked normally through one copy is skipped by the other copy too.
const SharedNormal = makeNodeClass("DenoPanelNode");
await registerNormally(SharedNormal, { name: "DenoPanelNode" });
createNode(SharedNormal, "DenoPanelNode");
assert.equal(patchCalls.filter((call) => call.nodeType === SharedNormal).length, 1);

console.log("late_node_types_harness passed");
