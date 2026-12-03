import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

import type { CollabAPI } from "../collab/Collab";

export interface ParsedDopameLink {
  kind: "room" | "share";
  id: string;
  key: string;
  hash: string;
  url: string;
}

export interface DopameConfirmRequest {
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
  tone: "danger" | "primary";
  resolve: (confirmed: boolean) => void;
}

export interface DopameToastItem {
  id: number;
  message: string;
  tone: "info" | "success" | "error";
}

export interface DopameBridgeState {
  excalidrawAPI: ExcalidrawImperativeAPI | null;
  collabAPI: CollabAPI | null;
  openLinkInApp: ((rawLink: string) => Promise<ParsedDopameLink>) | null;
  createShareLink: (() => Promise<string>) | null;
  openStudioTab: ((tab: "links" | "snapshots" | "diagram" | "outline") => void) | null;
  openLinkModal: (() => void) | null;
}

const RE_ROOM = /^#room=([a-zA-Z0-9_-]+),([a-zA-Z0-9_-]{22})$/;
const RE_SHARE = /^#json=([a-zA-Z0-9_-]+),([a-zA-Z0-9_-]{22})$/;

export const dopameBridge: DopameBridgeState = {
  excalidrawAPI: null,
  collabAPI: null,
  openLinkInApp: null,
  createShareLink: null,
  openStudioTab: null,
  openLinkModal: null,
};

type ConfirmListener = (req: DopameConfirmRequest | null) => void;
type ToastListener = (item: DopameToastItem) => void;
type HistoryListener = () => void;

const confirmListeners = new Set<ConfirmListener>();
const toastListeners = new Set<ToastListener>();
const historyListeners = new Set<HistoryListener>();
let toastSeq = 1;

export function subscribeConfirmDialog(listener: ConfirmListener): () => void {
  confirmListeners.add(listener);
  return () => confirmListeners.delete(listener);
}

export function subscribeDopameToast(listener: ToastListener): () => void {
  toastListeners.add(listener);
  return () => toastListeners.delete(listener);
}

export function subscribeHistoryUpdated(listener: HistoryListener): () => void {
  historyListeners.add(listener);
  return () => historyListeners.delete(listener);
}

export function emitHistoryUpdated(): void {
  for (const fn of historyListeners) {
    fn();
  }
}

export function notifyDopameToast(
  message: string,
  tone: "info" | "success" | "error" = "info",
): void {
  const item: DopameToastItem = {
    id: toastSeq++,
    message,
    tone,
  };
  for (const fn of toastListeners) {
    fn(item);
  }
  if (dopameBridge.excalidrawAPI && tone !== "error") {
    try {
      dopameBridge.excalidrawAPI.setToast({ message, duration: 3000 });
    } catch {
      // ignore if editor is not mounted yet
    }
  }
}

export function openDopameConfirm(opts: {
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "danger" | "primary";
}): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (confirmListeners.size === 0) {
      resolve(true);
      return;
    }
    const req: DopameConfirmRequest = {
      title: opts.title,
      description: opts.description,
      confirmLabel: opts.confirmLabel || "Confirm",
      cancelLabel: opts.cancelLabel || "Cancel",
      tone: opts.tone || "danger",
      resolve: (confirmed: boolean) => {
        for (const fn of confirmListeners) {
          fn(null);
        }
        resolve(confirmed);
      },
    };
    for (const fn of confirmListeners) {
      fn(req);
    }
  });
}

export function parseDopameLink(rawInput: string): ParsedDopameLink | null {
  const trimmed = (rawInput || "").trim();
  if (!trimmed) {
    return null;
  }

  let hash = trimmed;
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    try {
      hash = new URL(trimmed).hash;
    } catch {
      return null;
    }
  } else if (trimmed.includes("#")) {
    hash = trimmed.slice(trimmed.indexOf("#"));
  } else if (trimmed.startsWith("room=") || trimmed.startsWith("json=")) {
    hash = `#${trimmed}`;
  }

  const roomMatch = hash.match(RE_ROOM);
  if (roomMatch) {
    const normalizedHash = `#room=${roomMatch[1]},${roomMatch[2]}`;
    return {
      kind: "room",
      id: roomMatch[1],
      key: roomMatch[2],
      hash: normalizedHash,
      url: `${window.location.origin}${window.location.pathname}${normalizedHash}`,
    };
  }

  const shareMatch = hash.match(RE_SHARE);
  if (shareMatch) {
    const normalizedHash = `#json=${shareMatch[1]},${shareMatch[2]}`;
    return {
      kind: "share",
      id: shareMatch[1],
      key: shareMatch[2],
      hash: normalizedHash,
      url: `${window.location.origin}${window.location.pathname}${normalizedHash}`,
    };
  }

  return null;
}

export async function recordLinkHistory(entry: {
  kind: "room" | "share";
  label?: string;
  hash: string;
  url: string;
  elementCount?: number;
}): Promise<void> {
  try {
    await fetch("/api/dopame/history", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(entry),
    });
    emitHistoryUpdated();
  } catch {
    // non-fatal background bookkeeping
  }
}

export async function openExcalidrawInNewWindow(hash?: string): Promise<boolean> {
  const targetHash = hash ?? window.location.hash ?? "";
  try {
    const mod = (await import("acde:open")) as {
      default?:
        | ((
            appId: string,
            request?: unknown,
            options?: { newWindow?: boolean },
          ) => Promise<unknown>)
        | {
            open?: (
              appId: string,
              request?: unknown,
              options?: { newWindow?: boolean },
            ) => Promise<unknown>;
          };
      open?: (
        appId: string,
        request?: unknown,
        options?: { newWindow?: boolean },
      ) => Promise<unknown>;
    };
    const openFn =
      typeof mod?.default === "function"
        ? mod.default
        : typeof mod?.open === "function"
          ? mod.open
          : typeof mod?.default?.open === "function"
            ? mod.default.open
            : null;
    if (typeof openFn !== "function") {
      return false;
    }
    await openFn(
      "excalidraw",
      targetHash
        ? { kind: "join-board", hash: targetHash }
        : { kind: "join-board", hash: "" },
      { newWindow: true },
    );
    return true;
  } catch {
    return false;
  }
}

export function focusCanvasElements(
  api: ExcalidrawImperativeAPI,
  elements?: readonly any[],
): void {
  try {
    const anyApi = api as any;
    if (typeof anyApi.setViewport === "function") {
      anyApi.setViewport(
        elements && elements.length > 0
          ? { target: elements, fit: "scale-down", animation: false }
          : { fit: "scale-down", animation: false },
      );
    } else if (typeof anyApi.scrollToContent === "function") {
      anyApi.scrollToContent(elements, { fitToContent: false });
    }
  } catch {
    // non-fatal viewport adjustment
  }
}

export function attachDopameWindowRequestListener(
  onOpenHash: (hash: string) => void,
): () => void {
  let cancelled = false;
  let unsubscribe: (() => void) | null = null;

  (async () => {
    try {
      const mod = (await import("acde:window")) as any;
      const winApi = mod?.default ?? mod?.window ?? mod;
      const handleReq = (req: any) => {
        if (cancelled || !req || typeof req !== "object") {
          return;
        }
        const rawHash =
          typeof req.hash === "string"
            ? req.hash
            : typeof req.url === "string"
              ? req.url
              : "";
        if (rawHash) {
          onOpenHash(rawHash);
        }
      };

      if (typeof winApi?.on === "function") {
        const ret = winApi.on("request", handleReq);
        if (typeof ret === "function") {
          unsubscribe = ret;
        }
      } else if (typeof winApi?.onRequest === "function") {
        const ret = winApi.onRequest(handleReq);
        if (typeof ret === "function") {
          unsubscribe = ret;
        }
      }
      if (typeof winApi?.getRequest === "function") {
        const initial = await winApi.getRequest();
        if (initial) {
          handleReq(initial);
        }
      } else if (winApi?.request) {
        handleReq(winApi.request);
      }
    } catch {
      // Running outside Dopame host (e.g. plain browser dev mode)
    }
  })();

  return () => {
    cancelled = true;
    try {
      unsubscribe?.();
    } catch {
      // ignore
    }
  };
}
