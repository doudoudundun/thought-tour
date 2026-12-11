import { safeInteractiveHtmlSlug } from "@thought-tour/shared";

export interface GraphImageBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface ExportGraphImageOptions {
  bounds: GraphImageBounds;
  title?: string;
  theme?: "dark" | "light";
  padding?: number;
  scale?: number;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const COMPUTED_SVG_PROPS = [
  "fill",
  "fill-opacity",
  "stroke",
  "stroke-width",
  "stroke-dasharray",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-opacity",
  "opacity",
  "font-family",
  "font-size",
  "font-weight",
  "letter-spacing",
  "text-anchor",
  "dominant-baseline"
] as const;

const CSS_TRANSLATE_RE = /translate\(\s*(-?[\d.]+)(?:px)?\s*,\s*(-?[\d.]+)(?:px)?\s*\)/i;

/**
 * Converts CSS `style="transform: translate(Xpx, Ypx)"` into native SVG `transform="translate(X, Y)"`
 * so standalone vector viewers and Canvas PNG rasterizers preserve exact node/domain coordinates.
 */
export function cssTranslateToSvgTransform(styleTransform: string): string | null {
  const m = CSS_TRANSLATE_RE.exec(styleTransform);
  if (!m) return null;
  return `translate(${m[1]}, ${m[2]})`;
}

function inlineSvgStyles(live: Element, clone: Element): void {
  const win = typeof window !== "undefined" ? window : null;
  if (win && typeof win.getComputedStyle === "function") {
    const computed = win.getComputedStyle(live);
    for (const prop of COMPUTED_SVG_PROPS) {
      const value = computed.getPropertyValue(prop).trim();
      if (!value || value === "normal") continue;
      if (prop === "stroke-dasharray" && value === "none") continue;
      clone.setAttribute(prop, value);
    }
  }

  const inlineTransform = (live as SVGElement).style?.transform || "";
  if (inlineTransform && !clone.classList.contains("exploration-camera") && !clone.classList.contains("blueprint-camera")) {
    const svgTransform = cssTranslateToSvgTransform(inlineTransform);
    if (svgTransform) {
      clone.setAttribute("transform", svgTransform);
    }
  }
  clone.removeAttribute("style");

  const liveChildren = Array.from(live.children);
  const cloneChildren = Array.from(clone.children);
  for (let i = 0; i < liveChildren.length && i < cloneChildren.length; i++) {
    inlineSvgStyles(liveChildren[i], cloneChildren[i]);
  }
}

/**
 * Serializes a live ThoughtTour exploration/blueprint `<svg>` element into a
 * self-contained, theme-resolved, full-bounds standalone SVG document.
 */
export function buildStandaloneGraphSvg(
  svgElement: SVGSVGElement,
  options: ExportGraphImageOptions
): { svg: string; width: number; height: number } {
  const theme = options.theme ?? "dark";
  const pad = options.padding ?? 36;
  const footerHeight = options.title ? 30 : 0;
  const rawW = Math.max(320, Math.ceil(options.bounds.right - options.bounds.left));
  const rawH = Math.max(200, Math.ceil(options.bounds.bottom - options.bounds.top));
  const width = rawW + pad * 2;
  const height = rawH + pad * 2 + footerHeight;
  const shiftX = Math.round(pad - options.bounds.left);
  const shiftY = Math.round(pad - options.bounds.top);

  const clone = svgElement.cloneNode(true) as SVGSVGElement;
  inlineSvgStyles(svgElement, clone);

  // Strip interactive-only hit layers and transient animations
  clone
    .querySelectorAll(".exploration-edge-hit, .step-transition-fx, animateMotion, animate")
    .forEach((el) => el.remove());

  // Reset pan/zoom camera transform to capture the full graph bounds cleanly
  const camera = clone.querySelector(".exploration-camera, .blueprint-camera");
  if (camera) {
    camera.setAttribute("transform", `translate(${shiftX}, ${shiftY})`);
  }

  clone.setAttribute("xmlns", SVG_NS);
  clone.setAttribute("width", String(width));
  clone.setAttribute("height", String(height));
  clone.setAttribute("viewBox", `0 0 ${width} ${height}`);
  clone.removeAttribute("class");

  const doc = svgElement.ownerDocument;
  const bgColor = theme === "light" ? "#f6f8f7" : "#0b1111";
  const captionColor = theme === "light" ? "#526a65" : "#8ea9a4";

  const bgRect = doc.createElementNS(SVG_NS, "rect");
  bgRect.setAttribute("x", "0");
  bgRect.setAttribute("y", "0");
  bgRect.setAttribute("width", String(width));
  bgRect.setAttribute("height", String(height));
  bgRect.setAttribute("fill", bgColor);
  clone.insertBefore(bgRect, clone.firstChild);

  if (options.title) {
    const caption = doc.createElementNS(SVG_NS, "text");
    caption.setAttribute("x", String(pad));
    caption.setAttribute("y", String(height - 12));
    caption.setAttribute("fill", captionColor);
    caption.setAttribute("font-size", "11");
    caption.setAttribute(
      "font-family",
      '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif'
    );
    caption.textContent = `${options.title} · ThoughtTour`;
    clone.appendChild(caption);
  }

  const serialized = new XMLSerializer().serializeToString(clone);
  return {
    svg: `<?xml version="1.0" encoding="UTF-8"?>\n${serialized}`,
    width,
    height
  };
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  setTimeout(() => {
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, 150);
}

export function downloadGraphSvg(
  svgElement: SVGSVGElement,
  options: ExportGraphImageOptions
): string {
  const { svg } = buildStandaloneGraphSvg(svgElement, options);
  const slug = safeInteractiveHtmlSlug(options.title || "thought-tour-graph");
  const filename = `${slug}-architecture.svg`;
  triggerBlobDownload(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }), filename);
  return filename;
}

export async function downloadGraphPng(
  svgElement: SVGSVGElement,
  options: ExportGraphImageOptions
): Promise<string> {
  const { svg, width, height } = buildStandaloneGraphSvg(svgElement, options);
  const maxDim = 4096;
  const desiredScale = options.scale ?? 2;
  const scale = Math.min(desiredScale, maxDim / Math.max(width, height, 1));
  const targetW = Math.max(1, Math.round(width * scale));
  const targetH = Math.max(1, Math.round(height * scale));

  const svgBlob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
  const svgUrl = URL.createObjectURL(svgBlob);

  try {
    const img = await new Promise<HTMLImageElement>((resolveImg, rejectImg) => {
      const image = new Image();
      image.onload = () => resolveImg(image);
      image.onerror = () => rejectImg(new Error("无法将 SVG 架构图光栅化为 PNG"));
      image.src = svgUrl;
    });

    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D 上下文不可用");
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0, width, height);

    const pngBlob = await new Promise<Blob>((resolveBlob, rejectBlob) => {
      canvas.toBlob(
        (blob) => (blob ? resolveBlob(blob) : rejectBlob(new Error("生成 PNG 图像失败"))),
        "image/png"
      );
    });

    const slug = safeInteractiveHtmlSlug(options.title || "thought-tour-graph");
    const filename = `${slug}-architecture.png`;
    triggerBlobDownload(pngBlob, filename);
    return filename;
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
}
