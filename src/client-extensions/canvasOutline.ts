import type { ExcalidrawElement } from "@excalidraw/element/types";

export interface CanvasOutlineNode {
  id: string;
  type: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  frameId: string | null;
  fileId?: string;
}

export interface CanvasOutlineEdge {
  id: string;
  fromId: string | null;
  toId: string | null;
  fromLabel: string;
  toLabel: string;
  label: string;
}

export interface CanvasOutlineReport {
  totalElements: number;
  countsByType: Record<string, number>;
  nodes: CanvasOutlineNode[];
  edges: CanvasOutlineEdge[];
  images: CanvasOutlineNode[];
  frames: CanvasOutlineNode[];
  warnings: string[];
  markdown: string;
}

export function analyzeCanvasStructure(
  allElements: readonly ExcalidrawElement[],
  boardTitle = "Excalidraw Board",
): CanvasOutlineReport {
  const elements = allElements.filter((el) => !el.isDeleted);
  const byId = new Map<string, ExcalidrawElement>();
  for (const el of elements) {
    byId.set(el.id, el);
  }

  // Map containerId -> bound text string
  const boundTextByContainer = new Map<string, string>();
  const boundTextIds = new Set<string>();
  for (const el of elements) {
    if (el.type === "text" && el.containerId) {
      boundTextIds.add(el.id);
      const prev = boundTextByContainer.get(el.containerId);
      const text = ((el as any).originalText || el.text || "")
        .replace(/\s+/g, " ")
        .trim();
      if (text) {
        boundTextByContainer.set(
          el.containerId,
          prev ? `${prev} / ${text}` : text,
        );
      }
    }
  }

  const countsByType: Record<string, number> = {};
  const nodes: CanvasOutlineNode[] = [];
  const edges: CanvasOutlineEdge[] = [];
  const images: CanvasOutlineNode[] = [];
  const frames: CanvasOutlineNode[] = [];
  const warnings: string[] = [];

  for (const el of elements) {
    countsByType[el.type] = (countsByType[el.type] || 0) + 1;
  }

  const getLabelFor = (el: ExcalidrawElement): string => {
    if (el.type === "text") {
      return (
        ((el as any).originalText || el.text || "")
          .replace(/\s+/g, " ")
          .trim() || "(empty text)"
      );
    }
    if (el.type === "frame" || el.type === "magicframe") {
      return ((el as any).name || "").trim() || `Frame ${el.id.slice(0, 6)}`;
    }
    if (el.type === "image") {
      return `Image (${((el as any).fileId || el.id).slice(0, 8)})`;
    }
    const bound = boundTextByContainer.get(el.id);
    if (bound) {
      return bound;
    }
    return `${el.type} (${el.id.slice(0, 6)})`;
  };

  for (const el of elements) {
    if (boundTextIds.has(el.id)) {
      continue;
    }
    if (el.type === "arrow" || el.type === "line") {
      const startId = (el as any).startBinding?.elementId || null;
      const endId = (el as any).endBinding?.elementId || null;
      const fromEl = startId ? byId.get(startId) : undefined;
      const toEl = endId ? byId.get(endId) : undefined;
      edges.push({
        id: el.id,
        fromId: startId,
        toId: endId,
        fromLabel: fromEl ? getLabelFor(fromEl) : "Unbound start",
        toLabel: toEl ? getLabelFor(toEl) : "Unbound end",
        label: boundTextByContainer.get(el.id) || "",
      });
      continue;
    }

    const item: CanvasOutlineNode = {
      id: el.id,
      type: el.type,
      label: getLabelFor(el),
      x: Math.round(el.x),
      y: Math.round(el.y),
      width: Math.round(el.width),
      height: Math.round(el.height),
      frameId: el.frameId || null,
      ...(el.type === "image" ? { fileId: (el as any).fileId || undefined } : {}),
    };

    if (el.type === "image") {
      images.push(item);
    } else if (el.type === "frame" || el.type === "magicframe") {
      frames.push(item);
    }
    nodes.push(item);
  }

  // Quality & completeness hints
  const unlabeledShapes = elements.filter(
    (el) =>
      (el.type === "rectangle" ||
        el.type === "ellipse" ||
        el.type === "diamond") &&
      !boundTextByContainer.has(el.id),
  );
  if (unlabeledShapes.length > 0) {
    warnings.push(
      `${unlabeledShapes.length} shape(s) do not have a bound text label.`,
    );
  }
  const unboundArrows = edges.filter(
    (e) => e.fromId === null || e.toId === null,
  );
  if (unboundArrows.length > 0) {
    warnings.push(
      `${unboundArrows.length} connector(s) are not bound to shapes on both ends.`,
    );
  }

  // Build Markdown document
  const mdLines: string[] = [];
  mdLines.push(`# ${boardTitle}`);
  mdLines.push("");
  mdLines.push(`- Total elements: **${elements.length}**`);
  const summaryParts = Object.entries(countsByType)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}: ${v}`);
  if (summaryParts.length > 0) {
    mdLines.push(`- Breakdown: ${summaryParts.join(", ")}`);
  }
  mdLines.push("");

  if (frames.length > 0) {
    mdLines.push("## Frames");
    for (const frame of frames) {
      mdLines.push(`- **${frame.label}**`);
      const children = nodes.filter(
        (n) => n.frameId === frame.id && n.id !== frame.id,
      );
      for (const child of children) {
        mdLines.push(`  - [${child.type}] ${child.label}`);
      }
    }
    mdLines.push("");
  }

  const contentNodes = nodes.filter(
    (n) => n.type !== "frame" && n.type !== "magicframe" && n.type !== "image",
  );
  if (contentNodes.length > 0) {
    mdLines.push("## Elements");
    for (const n of contentNodes) {
      mdLines.push(`- [${n.type}] ${n.label} _(${n.x}, ${n.y})_`);
    }
    mdLines.push("");
  }

  if (edges.length > 0) {
    mdLines.push("## Connections");
    for (const e of edges) {
      const tag = e.label ? ` — _${e.label}_` : "";
      mdLines.push(`- ${e.fromLabel} -> ${e.toLabel}${tag}`);
    }
    mdLines.push("");
  }

  if (images.length > 0) {
    mdLines.push("## Images");
    for (const img of images) {
      mdLines.push(
        `- ${img.label} (${img.width}x${img.height} at ${img.x}, ${img.y})`,
      );
    }
    mdLines.push("");
  }

  return {
    totalElements: elements.length,
    countsByType,
    nodes,
    edges,
    images,
    frames,
    warnings,
    markdown: mdLines.join("\n").trim() + "\n",
  };
}
