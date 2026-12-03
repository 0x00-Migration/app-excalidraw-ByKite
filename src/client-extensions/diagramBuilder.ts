import { convertToExcalidrawElements } from "@excalidraw/excalidraw";
import type { ExcalidrawElementSkeleton } from "@excalidraw/excalidraw/data/transform";
import type { ExcalidrawElement } from "@excalidraw/element/types";

export type DiagramLayout = "horizontal" | "vertical" | "mindmap";

export interface ParsedDiagramNode {
  id: string;
  label: string;
  shape: "rectangle" | "ellipse" | "diamond";
  level: number;
}

export interface ParsedDiagramEdge {
  from: string;
  to: string;
  label?: string;
}

export interface ParsedDiagramSpec {
  nodes: ParsedDiagramNode[];
  edges: ParsedDiagramEdge[];
}

const NODE_PALETTE = [
  { bg: "#e7f5ff", stroke: "#1971c2" },
  { bg: "#f3f0ff", stroke: "#6741d9" },
  { bg: "#ebfbee", stroke: "#2f9e44" },
  { bg: "#fff4e6", stroke: "#d9480f" },
  { bg: "#fff0f6", stroke: "#c2255c" },
];

function parseNodeToken(raw: string): {
  label: string;
  shape: "rectangle" | "ellipse" | "diamond";
} {
  const text = raw.trim();
  if (text.startsWith("{") && text.endsWith("}") && text.length > 2) {
    return { label: text.slice(1, -1).trim(), shape: "diamond" };
  }
  if (text.startsWith("(") && text.endsWith(")") && text.length > 2) {
    return { label: text.slice(1, -1).trim(), shape: "ellipse" };
  }
  if (text.startsWith("[") && text.endsWith("]") && text.length > 2) {
    return { label: text.slice(1, -1).trim(), shape: "rectangle" };
  }
  return { label: text, shape: "rectangle" };
}

export function parseDiagramOutline(input: string): ParsedDiagramSpec {
  const lines = (input || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\t/g, "  "))
    .filter((line) => line.trim().length > 0 && !line.trim().startsWith("#"));

  const nodeMap = new Map<string, ParsedDiagramNode>();
  const edges: ParsedDiagramEdge[] = [];
  const edgeKeys = new Set<string>();
  let nodeSeq = 1;

  const ensureNode = (
    rawToken: string,
    suggestedLevel = 0,
  ): ParsedDiagramNode => {
    const { label, shape } = parseNodeToken(rawToken);
    const key = label.toLowerCase();
    const existing = nodeMap.get(key);
    if (existing) {
      return existing;
    }
    const created: ParsedDiagramNode = {
      id: `dnode_${nodeSeq++}`,
      label: label || `Node ${nodeSeq}`,
      shape,
      level: suggestedLevel,
    };
    nodeMap.set(key, created);
    return created;
  };

  const addEdge = (fromId: string, toId: string, label?: string) => {
    if (fromId === toId) {
      return;
    }
    const k = `${fromId}->${toId}:${label || ""}`;
    if (edgeKeys.has(k)) {
      return;
    }
    edgeKeys.add(k);
    edges.push({ from: fromId, to: toId, label: label?.trim() || undefined });
  };

  const indentStack: Array<{ indent: number; node: ParsedDiagramNode }> = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const arrowRegex = /\s*(?:-->|->|=>)\s*/;

    if (arrowRegex.test(trimmed)) {
      // Edge notation: A -> B -> C : optional label
      let edgeLabel: string | undefined;
      let chainPart = trimmed;
      const colonIdx = trimmed.lastIndexOf(":");
      if (colonIdx > trimmed.lastIndexOf(">")) {
        edgeLabel = trimmed.slice(colonIdx + 1).trim();
        chainPart = trimmed.slice(0, colonIdx).trim();
      }
      const parts = chainPart
        .split(arrowRegex)
        .map((p) => p.trim())
        .filter(Boolean);
      for (let i = 0; i < parts.length; i++) {
        const curr = ensureNode(parts[i], i);
        if (i > 0) {
          const prev = ensureNode(parts[i - 1], i - 1);
          addEdge(
            prev.id,
            curr.id,
            i === parts.length - 1 ? edgeLabel : undefined,
          );
        }
      }
      continue;
    }

    // Indented outline / tree notation
    const leadingSpaces = rawLine.match(/^ */)?.[0].length ?? 0;
    const cleanText = trimmed.replace(/^[-*•]\s+/, "");
    while (
      indentStack.length > 0 &&
      indentStack[indentStack.length - 1].indent >= leadingSpaces
    ) {
      indentStack.pop();
    }
    const level = indentStack.length;
    const node = ensureNode(cleanText, level);
    if (indentStack.length > 0) {
      const parent = indentStack[indentStack.length - 1].node;
      addEdge(parent.id, node.id);
    }
    indentStack.push({ indent: leadingSpaces, node });
  }

  // Recompute topological depth levels from roots so arrow graphs lay out cleanly
  const nodes = Array.from(nodeMap.values());
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const n of nodes) {
    inDegree.set(n.id, 0);
    adj.set(n.id, []);
  }
  for (const e of edges) {
    adj.get(e.from)?.push(e.to);
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
  }

  const depth = new Map<string, number>();
  const queue: string[] = [];
  for (const n of nodes) {
    if ((inDegree.get(n.id) ?? 0) === 0) {
      depth.set(n.id, 0);
      queue.push(n.id);
    }
  }
  if (queue.length === 0 && nodes.length > 0) {
    depth.set(nodes[0].id, 0);
    queue.push(nodes[0].id);
  }
  while (queue.length > 0) {
    const u = queue.shift()!;
    const uDepth = depth.get(u) ?? 0;
    for (const v of adj.get(u) || []) {
      const candidate = uDepth + 1;
      if ((depth.get(v) ?? -1) < candidate && candidate < nodes.length) {
        depth.set(v, candidate);
        queue.push(v);
      }
    }
  }
  for (const n of nodes) {
    n.level = depth.get(n.id) ?? n.level ?? 0;
  }

  return { nodes, edges };
}

export function buildExcalidrawDiagram(
  input: string,
  options: {
    layout?: DiagramLayout;
    originX?: number;
    originY?: number;
  } = {},
): {
  elements: ExcalidrawElement[];
  spec: ParsedDiagramSpec;
} {
  const layout: DiagramLayout = options.layout || "horizontal";
  const originX = options.originX ?? 120;
  const originY = options.originY ?? 120;
  const spec = parseDiagramOutline(input);
  if (spec.nodes.length === 0) {
    return { elements: [], spec };
  }

  const levels = new Map<number, ParsedDiagramNode[]>();
  for (const node of spec.nodes) {
    const list = levels.get(node.level) || [];
    list.push(node);
    levels.set(node.level, list);
  }

  const positions = new Map<
    string,
    { x: number; y: number; width: number; height: number }
  >();

  const sortedLevels = Array.from(levels.keys()).sort((a, b) => a - b);
  const colGap = 270;
  const rowGap = 135;

  for (const lvl of sortedLevels) {
    const group = levels.get(lvl)!;
    group.forEach((node, idx) => {
      const width = Math.min(240, Math.max(150, node.label.length * 10 + 44));
      const height = node.shape === "diamond" ? 84 : 66;
      const centeredOffset = (idx - (group.length - 1) / 2);

      let x = originX;
      let y = originY;
      if (layout === "horizontal") {
        x = originX + lvl * colGap;
        y = originY + 180 + centeredOffset * rowGap;
      } else if (layout === "vertical") {
        x = originX + 260 + centeredOffset * colGap;
        y = originY + lvl * rowGap;
      } else {
        // mindmap: root on left-center, branches fan right vertically
        x = originX + lvl * (colGap + 10);
        y = originY + 220 + centeredOffset * (rowGap - 10);
      }
      positions.set(node.id, { x, y, width, height });
    });
  }

  const skeletons: ExcalidrawElementSkeleton[] = [];
  const uidPrefix = `dg_${Date.now().toString(36)}_`;
  const idMap = new Map<string, string>();

  for (const node of spec.nodes) {
    const pos = positions.get(node.id)!;
    const palette = NODE_PALETTE[node.level % NODE_PALETTE.length];
    const elementId = `${uidPrefix}${node.id}`;
    idMap.set(node.id, elementId);
    skeletons.push({
      id: elementId,
      type: node.shape,
      x: pos.x,
      y: pos.y,
      width: pos.width,
      height: pos.height,
      backgroundColor: palette.bg,
      strokeColor: palette.stroke,
      fillStyle: "solid",
      strokeWidth: 2,
      roundness: node.shape === "rectangle" ? { type: 3 } : undefined,
      label: {
        text: node.label,
        fontSize: 16,
        strokeColor: "#1e1e1e",
      },
    } as ExcalidrawElementSkeleton);
  }

  for (const edge of spec.edges) {
    const fromPos = positions.get(edge.from);
    const toPos = positions.get(edge.to);
    const fromElId = idMap.get(edge.from);
    const toElId = idMap.get(edge.to);
    if (!fromPos || !toPos || !fromElId || !toElId) {
      continue;
    }

    const startX =
      layout === "vertical"
        ? fromPos.x + fromPos.width / 2
        : fromPos.x + fromPos.width;
    const startY =
      layout === "vertical"
        ? fromPos.y + fromPos.height
        : fromPos.y + fromPos.height / 2;
    const endX =
      layout === "vertical" ? toPos.x + toPos.width / 2 : toPos.x;
    const endY =
      layout === "vertical" ? toPos.y : toPos.y + toPos.height / 2;

    skeletons.push({
      type: "arrow",
      x: startX,
      y: startY,
      width: endX - startX,
      height: endY - startY,
      strokeColor: "#495057",
      strokeWidth: 2,
      start: { id: fromElId },
      end: { id: toElId },
      ...(edge.label ? { label: { text: edge.label, fontSize: 14 } } : {}),
    } as ExcalidrawElementSkeleton);
  }

  const elements = convertToExcalidrawElements(skeletons, {
    regenerateIds: false,
  });
  return { elements, spec };
}

export const DIAGRAM_TEMPLATES: Array<{
  id: string;
  name: string;
  layout: DiagramLayout;
  outline: string;
}> = [
  {
    id: "arch",
    name: "Local-First App Architecture",
    layout: "horizontal",
    outline: [
      "(User Window) -> [Canvas UI] -> [Socket.IO Relay]",
      "[Canvas UI] -> [AES-GCM Crypto] -> [Local Disk Store]",
      "[Socket.IO Relay] -> (Peer Window)",
    ].join("\n"),
  },
  {
    id: "flow",
    name: "Release Review Flow",
    layout: "vertical",
    outline: [
      "(Start) -> [Implement Feature] -> {All Checks Pass?}",
      "{All Checks Pass?} -> [Publish Build] : yes",
      "{All Checks Pass?} -> [Fix Issues] : no",
    ].join("\n"),
  },
  {
    id: "mindmap",
    name: "Project Mindmap",
    layout: "mindmap",
    outline: [
      "Product Roadmap",
      "  Collaboration",
      "    Live Cursors",
      "    Encrypted Rooms",
      "  Local Persistence",
      "    Board Snapshots",
      "    Share Links",
    ].join("\n"),
  },
];
