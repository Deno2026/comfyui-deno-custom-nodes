// Image loader cards (Multi Image Loader, MiniMax H3 Reference, Advanced Image
// Source Loader) show a picture from ComfyUI's input folder. A workflow saved on
// another PC can name a picture this PC does not have; the card then showed the
// browser's broken-image icon and nothing said why. When every preview address
// fails, the card names the problem and the next step instead. Front-end only:
// the saved list and what runs stay as they are (execution already stops with
// the same advice).

// Inputs the loaders accept but this browser cannot draw; such a file may well exist.
const NO_BROWSER_PREVIEW = /\.tiff?$/i;

export function missingImageNoticeText(path, disabled = false) {
    const source = String(path ?? "");
    if (NO_BROWSER_PREVIEW.test(source)) {
        return {
            kind: "no-preview",
            title: "No preview",
            hint: disabled ? "Disabled" : "TIFF",
            tooltip: `${source}\nThis browser cannot preview TIFF images.`,
        };
    }
    return {
        kind: "missing",
        title: "Missing file",
        hint: disabled ? "Disabled" : "Re-add via Upload",
        tooltip: `${source}\nNot found in ComfyUI's input folder on this PC. `
            + "Re-add it with Upload or Input Folder, or remove this card.",
    };
}

// overlay: cover a card whose image box has no layout of its own (Multi, H3);
// otherwise fill the flex preview box it is placed in (Advanced).
export function createMissingImageNotice(path, { disabled = false, overlay = false } = {}) {
    const notice = document.createElement("div");
    const title = document.createElement("div");
    const hint = document.createElement("div");
    notice.dataset.denoMissingImage = "missing";
    notice.denoMissingImageParts = { path, title, hint };
    notice.style.cssText = `
        ${overlay ? "position:absolute; inset:0;" : "width:100%; height:100%;"}
        display:flex; flex-direction:column; align-items:center; justify-content:center; gap:3px;
        padding:6px; box-sizing:border-box; text-align:center;
    `;
    title.style.cssText = "font:800 11px sans-serif; max-width:100%; overflow-wrap:anywhere;";
    hint.style.cssText = "font:600 9px sans-serif; color:rgba(217, 255, 229, 0.78); max-width:100%; overflow-wrap:anywhere;";
    notice.append(title, hint);
    setMissingImageNoticeDisabled(notice, disabled);
    return notice;
}

export function setMissingImageNoticeDisabled(notice, disabled) {
    const parts = notice?.denoMissingImageParts;
    if (!parts) {
        return;
    }
    const text = missingImageNoticeText(parts.path, disabled);
    const missing = text.kind === "missing";
    notice.dataset.denoMissingImage = text.kind;
    notice.title = text.tooltip;
    // Only a missing file reads as a problem; an existing TIFF just has no preview.
    notice.style.background = missing ? "rgba(70, 20, 20, 0.28)" : "rgba(0, 0, 0, 0.35)";
    parts.title.style.color = missing ? "#ffd1d1" : "#d9ffe5";
    parts.title.textContent = text.title;
    parts.hint.textContent = text.hint;
}

// The card border joins the notice only for a missing file.
export const MISSING_IMAGE_CARD_BORDER = "rgba(255,150,150,0.45)";
