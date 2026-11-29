import { app } from "../../scripts/app.js";

// Some ComfyUI hosts register only part of the node library at startup and add
// the rest when a node is first used. On that late path they skip the
// `beforeRegisterNodeDef` extension hook, so DENO node classes never receive
// their canvas setup (previews, panels, saved-value restore). The node
// constructor still calls the `nodeCreated` hook, before LiteGraph assigns
// `node.type` and calls `onNodeCreated`.
//
// When a node is created from a class whose `beforeRegisterNodeDef` pass never
// ran, this extension runs every DENO extension's `beforeRegisterNodeDef` for
// that class once, synchronously. The node's own `onNodeCreated`, `configure`
// and `onConfigure` then follow the same path as on a host that registers every
// node type up front. Classes that went through the normal hook are recorded
// and left alone, so nothing is patched twice.

const EXTENSION_NAME = "Deno.LateNodeTypes";
const EXTENSION_PREFIX = "Deno.";
const DISABLED_SETTING = "Comfy.Extension.Disabled";
const STATE_KEY = Symbol.for("deno.lateNodeTypes.v1");

function sharedState() {
    let state = globalThis[STATE_KEY];
    if (!state) {
        // Shared through the page so a second copy of this file (for example in
        // another DENO pack) reads the same records instead of patching again.
        state = { hooked: new WeakSet(), applied: new WeakMap() };
        Object.defineProperty(globalThis, STATE_KEY, { value: state });
    }
    return state;
}

function inheritsHandledClass(nodeType, state) {
    let current = Object.getPrototypeOf(nodeType);
    while (typeof current === "function" && current !== Function.prototype) {
        if (state.hooked.has(current) || state.applied.has(current)) {
            return true;
        }
        current = Object.getPrototypeOf(current);
    }
    return false;
}

function registeredExtensions(appRef) {
    const extensions = appRef?.extensions;
    if (Array.isArray(extensions)) {
        return extensions;
    }
    return extensions && typeof extensions === "object" ? Object.values(extensions) : [];
}

function disabledExtensionNames(appRef) {
    try {
        const value =
            appRef?.extensionManager?.setting?.get?.(DISABLED_SETTING) ??
            appRef?.ui?.settings?.getSettingValue?.(DISABLED_SETTING);
        return new Set(Array.isArray(value) ? value : []);
    } catch {
        return new Set();
    }
}

function reportFailure(extensionName, nodeName, error) {
    console.warn(`[${EXTENSION_NAME}] ${extensionName} could not set up ${nodeName}.`, error);
}

function applyLateNodeType(node, appRef = app) {
    const nodeType = node?.constructor;
    const nodeData = nodeType?.nodeData;
    const nodeName = nodeData?.name;
    if (typeof nodeType !== "function" || !nodeType.prototype || typeof nodeName !== "string" || !nodeName) {
        return 0;
    }
    if (nodeType.comfyClass && nodeType.comfyClass !== nodeName) {
        return 0;
    }

    const state = sharedState();
    if (state.hooked.has(nodeType) || inheritsHandledClass(nodeType, state)) {
        return 0;
    }

    let applied = state.applied.get(nodeType);
    if (!applied) {
        applied = new Set();
        state.applied.set(nodeType, applied);
    }

    const disabled = disabledExtensionNames(appRef);
    let count = 0;
    for (const extension of registeredExtensions(appRef)) {
        const extensionName = extension?.name;
        if (
            typeof extensionName !== "string" ||
            !extensionName.startsWith(EXTENSION_PREFIX) ||
            extensionName === EXTENSION_NAME ||
            typeof extension.beforeRegisterNodeDef !== "function" ||
            disabled.has(extensionName) ||
            applied.has(extensionName)
        ) {
            continue;
        }
        applied.add(extensionName);
        count += 1;
        try {
            const result = extension.beforeRegisterNodeDef(nodeType, nodeData, appRef);
            if (result && typeof result.catch === "function") {
                result.catch((error) => reportFailure(extensionName, nodeName, error));
            }
        } catch (error) {
            reportFailure(extensionName, nodeName, error);
        }
    }
    return count;
}

app.registerExtension({
    name: EXTENSION_NAME,
    beforeRegisterNodeDef(nodeType) {
        if (typeof nodeType === "function") {
            sharedState().hooked.add(nodeType);
        }
    },
    nodeCreated(node) {
        applyLateNodeType(node, app);
    },
    loadedGraphNode(node) {
        applyLateNodeType(node, app);
    },
});

if (
    typeof globalThis !== "undefined" &&
    typeof globalThis.__DENO_LATE_NODE_TYPES_TEST_HOOK__ === "function"
) {
    globalThis.__DENO_LATE_NODE_TYPES_TEST_HOOK__({
        EXTENSION_NAME,
        STATE_KEY,
        applyLateNodeType,
    });
}
