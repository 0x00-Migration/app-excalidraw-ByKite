import {
  CaptureUpdateAction,
  Sidebar,
  useExcalidrawAPI,
} from "@excalidraw/excalidraw";
import { copyTextToSystemClipboard } from "@excalidraw/excalidraw/clipboard";
import type { BinaryFileData } from "@excalidraw/excalidraw/types";
import {
  Copy,
  Download,
  ExternalLink,
  FileText,
  FolderClock,
  GitBranch,
  History,
  Link2,
  PlusSquare,
  RefreshCw,
  Save,
  Trash2,
  Wand2,
  X,
} from "lucide-react";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";

import { useAtomValue } from "../app-jotai";
import {
  activeRoomLinkAtom,
  collabAPIAtom,
  isCollaboratingAtom,
} from "../collab/Collab";

import { analyzeCanvasStructure } from "./canvasOutline";
import {
  buildExcalidrawDiagram,
  DIAGRAM_TEMPLATES,
  parseDiagramOutline,
  type DiagramLayout,
} from "./diagramBuilder";
import {
  dopameBridge,
  focusCanvasElements,
  notifyDopameToast,
  openExcalidrawInNewWindow,
  parseDopameLink,
  subscribeConfirmDialog,
  subscribeDopameToast,
  subscribeHistoryUpdated,
  type DopameConfirmRequest,
  type DopameToastItem,
} from "./dopameRuntime";

import "./DopameStudio.scss";

export type StudioTab = "links" | "snapshots" | "diagram" | "outline";

interface SnapshotSummary {
  id: string;
  name: string;
  note: string;
  elementCount: number;
  fileCount: number;
  createdAt: number;
  updatedAt: number;
}

interface LinkHistoryEntry {
  id: string;
  kind: "room" | "share";
  label: string;
  hash: string;
  url: string;
  elementCount?: number;
  updatedAt: number;
}

function formatShortTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString(undefined, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function getDopamePortalRoot(): HTMLElement {
  return (
    (document.querySelector(".excalidraw") as HTMLElement | null) ||
    document.body
  );
}

export const DopameConfirmPortal: React.FC = () => {
  const [req, setReq] = useState<DopameConfirmRequest | null>(null);

  useEffect(() => {
    return subscribeConfirmDialog(setReq);
  }, []);

  useEffect(() => {
    if (!req) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        req.resolve(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [req]);

  if (!req) {
    return null;
  }

  return createPortal(
    <div
      className="dopame-modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          req.resolve(false);
        }
      }}
    >
      <div
        className="dopame-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="dopame-confirm-title"
        aria-describedby="dopame-confirm-desc"
      >
        <div className="dopame-modal__header">
          <h2 id="dopame-confirm-title" className="dopame-modal__title">
            {req.title}
          </h2>
          <button
            type="button"
            className="dopame-icon-btn"
            aria-label="Close confirmation dialog"
            onClick={() => req.resolve(false)}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <p id="dopame-confirm-desc" className="dopame-modal__desc">
          {req.description}
        </p>
        <div className="dopame-modal__footer">
          <button
            type="button"
            className="dopame-btn dopame-btn--secondary"
            onClick={() => req.resolve(false)}
          >
            {req.cancelLabel}
          </button>
          <button
            type="button"
            className={
              req.tone === "danger"
                ? "dopame-btn dopame-btn--danger"
                : "dopame-btn dopame-btn--primary"
            }
            autoFocus
            onClick={() => req.resolve(true)}
          >
            {req.confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    getDopamePortalRoot(),
  );
};

export const DopameToastPortal: React.FC = () => {
  const [toasts, setToasts] = useState<DopameToastItem[]>([]);

  useEffect(() => {
    return subscribeDopameToast((item) => {
      if (item.tone !== "error") {
        return;
      }
      setToasts((prev) => [...prev.slice(-2), item]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== item.id));
      }, 4500);
    });
  }, []);

  if (toasts.length === 0) {
    return null;
  }

  return createPortal(
    <div className="dopame-toast-stack" role="status" aria-live="polite">
      {toasts.map((item) => (
        <div key={item.id} className={`dopame-toast dopame-toast--${item.tone}`}>
          <span>{item.message}</span>
          <button
            type="button"
            className="dopame-icon-btn"
            aria-label="Dismiss notification"
            onClick={() =>
              setToasts((prev) => prev.filter((t) => t.id !== item.id))
            }
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>,
    getDopamePortalRoot(),
  );
};

export const DopameOpenLinkModal: React.FC<{
  open: boolean;
  onClose: () => void;
}> = ({ open, onClose }) => {
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) {
      setError(null);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  const handleOpenCurrent = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseDopameLink(input);
    if (!parsed) {
      setError(
        "Enter a valid room link (#room=<id>,<key>) or read-only share link (#json=<id>,<key>).",
      );
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (!dopameBridge.openLinkInApp) {
        throw new Error("Editor link handler not ready");
      }
      await dopameBridge.openLinkInApp(parsed.hash);
      setInput("");
      onClose();
    } catch (err: any) {
      setError(err?.message || "Failed to open link");
    } finally {
      setBusy(false);
    }
  };

  const handleOpenNewWindow = async () => {
    const parsed = parseDopameLink(input);
    if (!parsed) {
      setError(
        "Enter a valid room link (#room=<id>,<key>) or read-only share link (#json=<id>,<key>).",
      );
      return;
    }
    const ok = await openExcalidrawInNewWindow(parsed.hash);
    if (ok) {
      setInput("");
      onClose();
    } else {
      setError("Multi-window opening is unavailable in this environment.");
    }
  };

  return createPortal(
    <div
      className="dopame-modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="dopame-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dopame-open-link-title"
      >
        <div className="dopame-modal__header">
          <h2 id="dopame-open-link-title" className="dopame-modal__title">
            Open Room or Share Link
          </h2>
          <button
            type="button"
            className="dopame-icon-btn"
            aria-label="Close open link dialog"
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <p className="dopame-modal__desc">
          Paste a collaboration room URL (<code>#room=...</code>) or a read-only
          share snapshot URL (<code>#json=...</code>).
        </p>
        <form onSubmit={handleOpenCurrent} className="dopame-form">
          <label htmlFor="dopame-link-input" className="dopame-label">
            Excalidraw Link or Hash
          </label>
          <input
            id="dopame-link-input"
            type="text"
            className="dopame-input"
            placeholder="http://acde.local/#room=... or #json=..."
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              setError(null);
            }}
            autoFocus
          />
          {error && (
            <div className="dopame-error" role="alert">
              {error}
            </div>
          )}
          <div className="dopame-modal__footer">
            <button
              type="button"
              className="dopame-btn dopame-btn--secondary"
              onClick={handleOpenNewWindow}
              disabled={busy}
            >
              Open in New Window
            </button>
            <button
              type="submit"
              className="dopame-btn dopame-btn--primary"
              disabled={busy}
            >
              {busy ? "Opening..." : "Open Link"}
            </button>
          </div>
        </form>
      </div>
    </div>,
    getDopamePortalRoot(),
  );
};

export const DopameTopBarActions: React.FC<{
  onOpenLinkModal: () => void;
  onOpenStudio: () => void;
}> = ({ onOpenLinkModal, onOpenStudio }) => {
  const activeRoomLink = useAtomValue(activeRoomLinkAtom);

  const handleNewWindow = async () => {
    const hash = activeRoomLink
      ? parseDopameLink(activeRoomLink)?.hash || ""
      : window.location.hash || "";
    const ok = await openExcalidrawInNewWindow(hash);
    if (!ok) {
      notifyDopameToast(
        "New window launch requires the Dopame desktop window host.",
        "info",
      );
    }
  };

  return (
    <div className="dopame-topbar-group" role="group" aria-label="Dopame tools">
      <button
        type="button"
        className="dopame-topbar-btn"
        aria-label="Open room or share link"
        title="Open room or share link"
        onClick={onOpenLinkModal}
      >
        <Link2 size={15} aria-hidden="true" />
        <span>Open Link</span>
      </button>
      <button
        type="button"
        className="dopame-topbar-btn"
        aria-label="Open in new window"
        title="Open a new Excalidraw window"
        onClick={handleNewWindow}
      >
        <PlusSquare size={15} aria-hidden="true" />
        <span>New Window</span>
      </button>
      <button
        type="button"
        className="dopame-topbar-btn dopame-topbar-btn--accent"
        aria-label="Open Dopame Studio panel"
        title="Open Dopame Studio (Links, Snapshots, Diagram Builder, Outline)"
        onClick={onOpenStudio}
      >
        <Wand2 size={15} aria-hidden="true" />
        <span>Studio</span>
      </button>
    </div>
  );
};

export const DopameStudioSidebar: React.FC<{
  activeTab: StudioTab;
  onSelectTab: (tab: StudioTab) => void;
  onOpenLinkModal: () => void;
}> = ({ activeTab, onSelectTab, onOpenLinkModal }) => {
  const excalidrawAPI = useExcalidrawAPI();
  const collabAPI = useAtomValue(collabAPIAtom);
  const isCollaborating = useAtomValue(isCollaboratingAtom);
  const activeRoomLink = useAtomValue(activeRoomLinkAtom);

  // Feature 1: Links & History state
  const [quickLinkInput, setQuickLinkInput] = useState("");
  const [quickLinkError, setQuickLinkError] = useState<string | null>(null);
  const [history, setHistory] = useState<LinkHistoryEntry[]>([]);

  // Feature 2: Local Snapshots state
  const [snapshots, setSnapshots] = useState<SnapshotSummary[]>([]);
  const [snapName, setSnapName] = useState("");
  const [snapNote, setSnapNote] = useState("");
  const [snapBusy, setSnapBusy] = useState(false);

  // Feature 3: Diagram Builder state
  const [diagramOutline, setDiagramOutline] = useState(
    DIAGRAM_TEMPLATES[0].outline,
  );
  const [diagramLayout, setDiagramLayout] = useState<DiagramLayout>(
    DIAGRAM_TEMPLATES[0].layout,
  );
  const [diagramReplace, setDiagramReplace] = useState(false);

  // Feature 4: Outline & Audit state
  const [outlineTick, setOutlineTick] = useState(0);
  const [typeFilter, setTypeFilter] = useState<string>("all");

  const refreshHistory = useCallback(async () => {
    try {
      const res = await fetch("/api/dopame/history");
      if (res.ok) {
        const json = (await res.json()) as { entries: LinkHistoryEntry[] };
        setHistory(json.entries || []);
      }
    } catch {
      // ignore
    }
  }, []);

  const refreshSnapshots = useCallback(async () => {
    try {
      const res = await fetch("/api/dopame/snapshots");
      if (res.ok) {
        const json = (await res.json()) as { snapshots: SnapshotSummary[] };
        setSnapshots(json.snapshots || []);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    refreshHistory();
    refreshSnapshots();
    return subscribeHistoryUpdated(refreshHistory);
  }, [refreshHistory, refreshSnapshots]);

  useEffect(() => {
    if (activeTab === "links") {
      refreshHistory();
    } else if (activeTab === "snapshots") {
      refreshSnapshots();
    } else if (activeTab === "outline") {
      setOutlineTick((n) => n + 1);
    }
  }, [activeTab, refreshHistory, refreshSnapshots]);

  const parsedDiagramPreview = useMemo(
    () => parseDiagramOutline(diagramOutline),
    [diagramOutline],
  );

  const outlineReport = useMemo(() => {
    if (!excalidrawAPI) {
      return analyzeCanvasStructure([], "Excalidraw Board");
    }
    return analyzeCanvasStructure(
      excalidrawAPI.getSceneElements(),
      excalidrawAPI.getName() || "Excalidraw Board",
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [excalidrawAPI, outlineTick, activeTab]);

  const handleOpenQuickLink = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseDopameLink(quickLinkInput);
    if (!parsed) {
      setQuickLinkError("Expected #room=<id>,<key> or #json=<id>,<key>.");
      return;
    }
    setQuickLinkError(null);
    if (dopameBridge.openLinkInApp) {
      await dopameBridge.openLinkInApp(parsed.hash);
      setQuickLinkInput("");
    }
  };

  const handleDeleteHistory = async (id: string) => {
    await fetch(`/api/dopame/history/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    refreshHistory();
  };

  const handleSaveSnapshot = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!excalidrawAPI) {
      return;
    }
    const finalName =
      snapName.trim() || `Snapshot ${new Date().toLocaleTimeString()}`;
    setSnapBusy(true);
    try {
      const elements = excalidrawAPI.getSceneElements();
      const appState = excalidrawAPI.getAppState();
      const files = excalidrawAPI.getFiles();
      const res = await fetch("/api/dopame/snapshots", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: finalName,
          note: snapNote.trim(),
          elements,
          appState: {
            viewBackgroundColor: appState.viewBackgroundColor,
            gridSize: appState.gridSize,
            theme: appState.theme,
          },
          files,
        }),
      });
      if (!res.ok) {
        throw new Error("Could not save snapshot");
      }
      setSnapName("");
      setSnapNote("");
      await refreshSnapshots();
      notifyDopameToast(`Saved snapshot "${finalName}"`, "success");
    } catch (err: any) {
      notifyDopameToast(err?.message || "Failed to save snapshot", "error");
    } finally {
      setSnapBusy(false);
    }
  };

  const handleRestoreSnapshot = async (id: string) => {
    if (!excalidrawAPI) {
      return;
    }
    try {
      const res = await fetch(
        `/api/dopame/snapshots/${encodeURIComponent(id)}`,
      );
      if (!res.ok) {
        throw new Error("Snapshot not found");
      }
      const { snapshot } = (await res.json()) as { snapshot: any };
      const fileList = Object.values(snapshot.files || {}) as BinaryFileData[];
      if (fileList.length > 0) {
        excalidrawAPI.addFiles(fileList);
      }
      excalidrawAPI.updateScene({
        elements: snapshot.elements || [],
        appState: snapshot.appState
          ? {
              viewBackgroundColor: snapshot.appState.viewBackgroundColor,
              gridSize: snapshot.appState.gridSize,
            }
          : undefined,
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      });
      focusCanvasElements(excalidrawAPI);
      if (collabAPI?.isCollaborating()) {
        collabAPI.syncElements(excalidrawAPI.getSceneElementsIncludingDeleted());
      }
      setOutlineTick((n) => n + 1);
      notifyDopameToast(`Restored snapshot "${snapshot.name}"`, "success");
    } catch (err: any) {
      notifyDopameToast(err?.message || "Failed to restore snapshot", "error");
    }
  };

  const handleDeleteSnapshot = async (id: string) => {
    await fetch(`/api/dopame/snapshots/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    refreshSnapshots();
  };

  const handleGenerateDiagram = () => {
    if (!excalidrawAPI) {
      return;
    }
    const existing = excalidrawAPI.getSceneElements();
    let originX = 120;
    let originY = 120;
    if (existing.length > 0 && !diagramReplace) {
      const maxY = Math.max(...existing.map((el) => el.y + el.height));
      originY = Math.round(maxY + 120);
    }

    const { elements: built, spec } = buildExcalidrawDiagram(diagramOutline, {
      layout: diagramLayout,
      originX,
      originY,
    });
    if (built.length === 0) {
      notifyDopameToast("Enter at least one node line first.", "error");
      return;
    }
    const nextElements = diagramReplace
      ? built
      : [...excalidrawAPI.getSceneElementsIncludingDeleted(), ...built];
    excalidrawAPI.updateScene({
      elements: nextElements,
      captureUpdate: CaptureUpdateAction.IMMEDIATELY,
    });
    focusCanvasElements(excalidrawAPI, built);
    if (collabAPI?.isCollaborating()) {
      collabAPI.syncElements(excalidrawAPI.getSceneElementsIncludingDeleted());
    }
    setOutlineTick((n) => n + 1);
    notifyDopameToast(
      `Inserted diagram (${spec.nodes.length} nodes, ${spec.edges.length} links)`,
      "success",
    );
  };

  const handleSelectElement = (elementId: string) => {
    if (!excalidrawAPI) {
      return;
    }
    const target = excalidrawAPI
      .getSceneElements()
      .find((el) => el.id === elementId);
    if (!target) {
      return;
    }
    excalidrawAPI.updateScene({
      appState: {
        selectedElementIds: { [elementId]: true },
      },
    });
    focusCanvasElements(excalidrawAPI, [target]);
  };

  const handleCopyMarkdown = async () => {
    try {
      await copyTextToSystemClipboard(outlineReport.markdown);
      notifyDopameToast("Copied Markdown outline to clipboard", "success");
    } catch {
      notifyDopameToast("Markdown outline ready in preview box", "info");
    }
  };

  const handleDownloadMarkdown = () => {
    const blob = new Blob([outlineReport.markdown], {
      type: "text/markdown;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(excalidrawAPI?.getName() || "excalidraw-board")
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")}.md`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const filteredNodes =
    typeFilter === "all"
      ? outlineReport.nodes
      : outlineReport.nodes.filter((n) => n.type === typeFilter);

  return (
    <Sidebar
      name="dopame-studio"
      className="dopame-studio-sidebar"
      docked={false}
    >
      <Sidebar.Header>
        <div className="dopame-studio-header">
          <span className="dopame-studio-header__title">Dopame Studio</span>
        </div>
      </Sidebar.Header>

      <div
        className="dopame-studio-tabs"
        role="tablist"
        aria-label="Dopame Studio sections"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "links"}
          className={`dopame-studio-tab ${
            activeTab === "links" ? "is-active" : ""
          }`}
          onClick={() => onSelectTab("links")}
        >
          <History size={14} aria-hidden="true" />
          <span>Links</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "snapshots"}
          className={`dopame-studio-tab ${
            activeTab === "snapshots" ? "is-active" : ""
          }`}
          onClick={() => onSelectTab("snapshots")}
        >
          <FolderClock size={14} aria-hidden="true" />
          <span>Snapshots</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "diagram"}
          className={`dopame-studio-tab ${
            activeTab === "diagram" ? "is-active" : ""
          }`}
          onClick={() => onSelectTab("diagram")}
        >
          <GitBranch size={14} aria-hidden="true" />
          <span>Diagram</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "outline"}
          className={`dopame-studio-tab ${
            activeTab === "outline" ? "is-active" : ""
          }`}
          onClick={() => onSelectTab("outline")}
        >
          <FileText size={14} aria-hidden="true" />
          <span>Outline</span>
        </button>
      </div>

      <div className="dopame-studio-body">
        {activeTab === "links" && (
          <section
            aria-label="Links and Rooms Hub"
            className="dopame-studio-section"
          >
            {isCollaborating && activeRoomLink && (
              <div className="dopame-card dopame-card--active">
                <div className="dopame-card__label">Active Room</div>
                <input
                  type="text"
                  readOnly
                  aria-label="Active collaboration room link"
                  className="dopame-input dopame-input--mono"
                  value={activeRoomLink}
                />
                <div className="dopame-btn-row">
                  <button
                    type="button"
                    className="dopame-btn dopame-btn--secondary"
                    onClick={async () => {
                      await copyTextToSystemClipboard(activeRoomLink);
                      notifyDopameToast("Room link copied", "success");
                    }}
                  >
                    <Copy size={13} aria-hidden="true" />
                    <span>Copy</span>
                  </button>
                  <button
                    type="button"
                    className="dopame-btn dopame-btn--secondary"
                    onClick={() => {
                      const hash = parseDopameLink(activeRoomLink)?.hash || "";
                      openExcalidrawInNewWindow(hash);
                    }}
                  >
                    <ExternalLink size={13} aria-hidden="true" />
                    <span>Join in New Window</span>
                  </button>
                </div>
              </div>
            )}

            <form onSubmit={handleOpenQuickLink} className="dopame-card">
              <label htmlFor="studio-quick-link" className="dopame-card__label">
                Open Room or Share Link
              </label>
              <input
                id="studio-quick-link"
                type="text"
                className="dopame-input"
                placeholder="#room=... or #json=..."
                value={quickLinkInput}
                onChange={(e) => {
                  setQuickLinkInput(e.target.value);
                  setQuickLinkError(null);
                }}
              />
              {quickLinkError && (
                <div className="dopame-error" role="alert">
                  {quickLinkError}
                </div>
              )}
              <div className="dopame-btn-row">
                <button
                  type="submit"
                  className="dopame-btn dopame-btn--primary"
                >
                  Open Here
                </button>
                <button
                  type="button"
                  className="dopame-btn dopame-btn--secondary"
                  onClick={onOpenLinkModal}
                >
                  Open Modal
                </button>
              </div>
            </form>

            <div className="dopame-list-header">
              <span>Recent Rooms & Shares ({history.length})</span>
              <button
                type="button"
                className="dopame-icon-btn"
                aria-label="Refresh recent links"
                onClick={refreshHistory}
              >
                <RefreshCw size={13} aria-hidden="true" />
              </button>
            </div>

            {history.length === 0 ? (
              <p className="dopame-empty">
                Start a live room or export a read-only link to populate your
                local history.
              </p>
            ) : (
              <ul className="dopame-list">
                {history.map((entry) => (
                  <li key={entry.id} className="dopame-list-item">
                    <div className="dopame-list-item__top">
                      <span
                        className={`dopame-badge dopame-badge--${entry.kind}`}
                      >
                        {entry.kind === "room" ? "Room" : "Share"}
                      </span>
                      <span className="dopame-list-item__title">
                        {entry.label}
                      </span>
                      <span className="dopame-list-item__meta">
                        {formatShortTime(entry.updatedAt)}
                      </span>
                    </div>
                    <div className="dopame-btn-row">
                      <button
                        type="button"
                        className="dopame-btn dopame-btn--small dopame-btn--primary"
                        onClick={() => dopameBridge.openLinkInApp?.(entry.hash)}
                      >
                        Open
                      </button>
                      <button
                        type="button"
                        className="dopame-btn dopame-btn--small dopame-btn--secondary"
                        onClick={() => openExcalidrawInNewWindow(entry.hash)}
                      >
                        New Window
                      </button>
                      <button
                        type="button"
                        className="dopame-icon-btn"
                        aria-label={`Remove ${entry.label} from history`}
                        onClick={() => handleDeleteHistory(entry.id)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {activeTab === "snapshots" && (
          <section
            aria-label="Local Board Snapshots"
            className="dopame-studio-section"
          >
            <form onSubmit={handleSaveSnapshot} className="dopame-card">
              <div className="dopame-card__label">Save Board Checkpoint</div>
              <label htmlFor="dopame-snap-name" className="dopame-label">
                Snapshot Name
              </label>
              <input
                id="dopame-snap-name"
                type="text"
                className="dopame-input"
                placeholder="e.g. Architecture v2"
                value={snapName}
                onChange={(e) => setSnapName(e.target.value)}
              />
              <label htmlFor="dopame-snap-note" className="dopame-label">
                Note (optional)
              </label>
              <input
                id="dopame-snap-note"
                type="text"
                className="dopame-input"
                placeholder="What changed in this revision?"
                value={snapNote}
                onChange={(e) => setSnapNote(e.target.value)}
              />
              <button
                type="submit"
                className="dopame-btn dopame-btn--primary"
                disabled={snapBusy}
              >
                <Save size={14} aria-hidden="true" />
                <span>{snapBusy ? "Saving..." : "Save Snapshot"}</span>
              </button>
            </form>

            <div className="dopame-list-header">
              <span>Saved Snapshots ({snapshots.length})</span>
              <button
                type="button"
                className="dopame-icon-btn"
                aria-label="Refresh snapshots"
                onClick={refreshSnapshots}
              >
                <RefreshCw size={13} aria-hidden="true" />
              </button>
            </div>

            {snapshots.length === 0 ? (
              <p className="dopame-empty">
                No local snapshots yet. Save a checkpoint to preserve elements
                and embedded images on disk.
              </p>
            ) : (
              <ul className="dopame-list">
                {snapshots.map((snap) => (
                  <li key={snap.id} className="dopame-list-item">
                    <div className="dopame-list-item__top">
                      <span className="dopame-list-item__title">
                        {snap.name}
                      </span>
                      <span className="dopame-list-item__meta">
                        {snap.elementCount} el · {snap.fileCount} img
                      </span>
                    </div>
                    {snap.note && (
                      <div className="dopame-list-item__note">{snap.note}</div>
                    )}
                    <div className="dopame-btn-row">
                      <button
                        type="button"
                        className="dopame-btn dopame-btn--small dopame-btn--primary"
                        onClick={() => handleRestoreSnapshot(snap.id)}
                      >
                        Restore
                      </button>
                      <button
                        type="button"
                        className="dopame-icon-btn"
                        aria-label={`Delete snapshot ${snap.name}`}
                        onClick={() => handleDeleteSnapshot(snap.id)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {activeTab === "diagram" && (
          <section
            aria-label="Quick Diagram Builder"
            className="dopame-studio-section"
          >
            <div className="dopame-card">
              <div className="dopame-card__label">Templates</div>
              <div className="dopame-chip-row">
                {DIAGRAM_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    className="dopame-chip"
                    onClick={() => {
                      setDiagramOutline(tpl.outline);
                      setDiagramLayout(tpl.layout);
                    }}
                  >
                    {tpl.name}
                  </button>
                ))}
              </div>

              <label htmlFor="dopame-diagram-layout" className="dopame-label">
                Layout Direction
              </label>
              <select
                id="dopame-diagram-layout"
                className="dopame-select"
                value={diagramLayout}
                onChange={(e) =>
                  setDiagramLayout(e.target.value as DiagramLayout)
                }
              >
                <option value="horizontal">Horizontal Architecture</option>
                <option value="vertical">Vertical Flowchart</option>
                <option value="mindmap">Indented Mindmap</option>
              </select>

              <label htmlFor="dopame-diagram-outline" className="dopame-label">
                Diagram Outline (<code>A -&gt; B</code> or indented lines)
              </label>
              <textarea
                id="dopame-diagram-outline"
                className="dopame-textarea"
                rows={7}
                value={diagramOutline}
                onChange={(e) => setDiagramOutline(e.target.value)}
              />

              <div className="dopame-preview-meta">
                Preview: {parsedDiagramPreview.nodes.length} nodes ·{" "}
                {parsedDiagramPreview.edges.length} connections
              </div>

              <label className="dopame-checkbox">
                <input
                  type="checkbox"
                  checked={diagramReplace}
                  onChange={(e) => setDiagramReplace(e.target.checked)}
                />
                <span>Replace existing canvas elements</span>
              </label>

              <button
                type="button"
                className="dopame-btn dopame-btn--primary"
                onClick={handleGenerateDiagram}
              >
                <Wand2 size={14} aria-hidden="true" />
                <span>Insert Diagram on Canvas</span>
              </button>
            </div>
          </section>
        )}

        {activeTab === "outline" && (
          <section
            aria-label="Canvas Structure Inspector and Markdown Outline"
            className="dopame-studio-section"
          >
            <div className="dopame-card">
              <div className="dopame-list-header">
                <span>
                  Board Summary ({outlineReport.totalElements} elements)
                </span>
                <button
                  type="button"
                  className="dopame-icon-btn"
                  aria-label="Refresh canvas outline"
                  onClick={() => setOutlineTick((n) => n + 1)}
                >
                  <RefreshCw size={13} aria-hidden="true" />
                </button>
              </div>

              {outlineReport.warnings.length > 0 && (
                <ul className="dopame-warnings" aria-label="Canvas audit hints">
                  {outlineReport.warnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              )}

              <label htmlFor="dopame-type-filter" className="dopame-label">
                Filter Elements
              </label>
              <select
                id="dopame-type-filter"
                className="dopame-select"
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value)}
              >
                <option value="all">
                  All nodes ({outlineReport.nodes.length})
                </option>
                {Object.entries(outlineReport.countsByType).map(([k, v]) => (
                  <option key={k} value={k}>
                    {k} ({v})
                  </option>
                ))}
              </select>

              {filteredNodes.length === 0 ? (
                <p className="dopame-empty">No matching elements on canvas.</p>
              ) : (
                <ul className="dopame-list dopame-list--compact">
                  {filteredNodes.slice(0, 40).map((node) => (
                    <li key={node.id} className="dopame-list-item">
                      <button
                        type="button"
                        className="dopame-outline-row"
                        onClick={() => handleSelectElement(node.id)}
                      >
                        <span className="dopame-badge dopame-badge--neutral">
                          {node.type}
                        </span>
                        <span className="dopame-outline-row__label">
                          {node.label}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="dopame-card">
              <div className="dopame-card__label">Markdown Outline</div>
              <textarea
                readOnly
                aria-label="Markdown canvas outline"
                className="dopame-textarea dopame-textarea--mono"
                rows={8}
                value={outlineReport.markdown}
              />
              <div className="dopame-btn-row">
                <button
                  type="button"
                  className="dopame-btn dopame-btn--secondary"
                  onClick={handleCopyMarkdown}
                >
                  <Copy size={13} aria-hidden="true" />
                  <span>Copy Markdown</span>
                </button>
                <button
                  type="button"
                  className="dopame-btn dopame-btn--primary"
                  onClick={handleDownloadMarkdown}
                >
                  <Download size={13} aria-hidden="true" />
                  <span>Download .md</span>
                </button>
              </div>
            </div>
          </section>
        )}
      </div>
    </Sidebar>
  );
};
