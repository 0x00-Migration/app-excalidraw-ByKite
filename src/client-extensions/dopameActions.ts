import {
  CaptureUpdateAction,
  convertToExcalidrawElements,
} from "@excalidraw/excalidraw";
import type { ExcalidrawElementSkeleton } from "@excalidraw/excalidraw/data/transform";
import type { BinaryFileData } from "@excalidraw/excalidraw/types";

import { analyzeCanvasStructure } from "./canvasOutline";
import { buildExcalidrawDiagram, type DiagramLayout } from "./diagramBuilder";
import {
  dopameBridge,
  focusCanvasElements,
  notifyDopameToast,
  parseDopameLink,
  recordLinkHistory,
} from "./dopameRuntime";

type ActionError = {
  readonly error: { readonly code: string; readonly message: string };
};
type ActionResult =
  | { readonly ok: true; readonly output?: unknown }
  | ActionError;

interface AcdeActionCall {
  readonly signal?: AbortSignal;
}

interface AcdeActionsModule {
  handle: <A = Record<string, unknown>>(
    name: string,
    handler: (
      args: A,
      call: AcdeActionCall,
    ) => ActionResult | Promise<ActionResult>,
  ) => () => boolean;
}

function requireAPI() {
  const api = dopameBridge.excalidrawAPI;
  if (!api) {
    throw new Error("Excalidraw editor is not initialized yet");
  }
  return api;
}

function syncIfCollaborating() {
  const api = dopameBridge.excalidrawAPI;
  const collab = dopameBridge.collabAPI;
  if (api && collab?.isCollaborating()) {
    collab.syncElements(api.getSceneElementsIncludingDeleted());
  }
}

export function readCanvasSummarySnapshot() {
  const api = requireAPI();
  const elements = api.getSceneElements();
  const appState = api.getAppState();
  const files = api.getFiles();
  const report = analyzeCanvasStructure(elements, api.getName());
  const collab = dopameBridge.collabAPI;
  const collaboratorValues = appState.collaborators
    ? Array.from(appState.collaborators.values())
    : [];
  const remotePointerCount = collaboratorValues.filter(
    (c: any) =>
      c &&
      c.pointer &&
      typeof c.pointer.x === "number" &&
      typeof c.pointer.y === "number",
  ).length;
  return {
    title: api.getName(),
    totalElements: report.totalElements,
    countsByType: report.countsByType,
    imageCount: Object.keys(files).length,
    theme: appState.theme,
    gridModeEnabled: Boolean(appState.gridSize),
    isCollaborating: Boolean(collab?.isCollaborating()),
    activeRoomLink: collab?.getActiveRoomLink() || null,
    collaboratorCount: appState.collaborators ? appState.collaborators.size : 0,
    remotePointerCount,
    texts: report.nodes
      .filter((n) => n.type !== "image")
      .map((n) => n.label),
  };
}

function wrapHandler<A extends Record<string, unknown>>(
  fn: (args: A, call: AcdeActionCall) => Promise<unknown>,
): (args: A, call: AcdeActionCall) => Promise<ActionResult> {
  return async (args, call) => {
    if (call?.signal?.aborted) {
      return { error: { code: "aborted", message: "Action call was aborted" } };
    }
    try {
      const output = await fn((args ?? {}) as A, call);
      return { ok: true, output };
    } catch (err) {
      return {
        error: {
          code: "action_failed",
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  };
}

export function registerDopameActions(): () => void {
  let cancelled = false;
  const disposers: Array<() => boolean> = [];

  (window as any).__dopameReadCanvasSummary = () => {
    try {
      return readCanvasSummarySnapshot();
    } catch {
      return null;
    }
  };

  (async () => {
    try {
      const mod = (await import("acde:actions")) as {
        default?: AcdeActionsModule;
        actions?: AcdeActionsModule;
      };
      const actions = mod?.default ?? mod?.actions ?? null;
      if (!actions || typeof actions.handle !== "function" || cancelled) {
        return;
      }

      const registerOne = <A extends Record<string, unknown>>(
        name: string,
        fn: (args: A, call: AcdeActionCall) => Promise<unknown>,
      ) => {
        const dispose = actions.handle<A>(name, wrapHandler(fn));
        if (typeof dispose === "function") {
          disposers.push(dispose);
        }
      };

      registerOne("get_canvas_summary", async () => {
        return readCanvasSummarySnapshot();
      });

      registerOne("list_elements", async (args) => {
        const api = requireAPI();
        const filterType =
          typeof args?.type === "string" && args.type.trim()
            ? args.type.trim()
            : null;
        const report = analyzeCanvasStructure(
          api.getSceneElements(),
          api.getName(),
        );
        const allItems = [
          ...report.nodes.map((n) => ({
            id: n.id,
            type: n.type,
            label: n.label,
            x: n.x,
            y: n.y,
            width: n.width,
            height: n.height,
            fileId: n.fileId || null,
          })),
          ...report.edges.map((e) => ({
            id: e.id,
            type: "arrow",
            label: e.label || `${e.fromLabel} -> ${e.toLabel}`,
            fromId: e.fromId,
            toId: e.toId,
          })),
        ];
        const filtered = filterType
          ? allItems.filter((item) => item.type === filterType)
          : allItems;
        return {
          total: filtered.length,
          elements: filtered,
        };
      });

      registerOne("add_shapes", async (args) => {
        const api = requireAPI();
        const shapesInput = Array.isArray(args?.shapes) ? args.shapes : [];
        if (shapesInput.length === 0) {
          throw new Error("shapes must be a non-empty array");
        }

        const skeletons: ExcalidrawElementSkeleton[] = shapesInput.map(
          (item: any, idx: number) => {
            const shapeType = item?.type || "rectangle";
            const x = typeof item?.x === "number" ? item.x : 140 + idx * 220;
            const y = typeof item?.y === "number" ? item.y : 140;
            const width =
              typeof item?.width === "number"
                ? item.width
                : shapeType === "text"
                  ? undefined
                  : 180;
            const height =
              typeof item?.height === "number"
                ? item.height
                : shapeType === "text"
                  ? undefined
                  : 80;

            if (shapeType === "text") {
              return {
                type: "text",
                x,
                y,
                text: String(item?.text || item?.label || "Text"),
                fontSize:
                  typeof item?.fontSize === "number" ? item.fontSize : 20,
                strokeColor: item?.strokeColor || "#1e1e1e",
              } as ExcalidrawElementSkeleton;
            }

            return {
              type: shapeType,
              x,
              y,
              width,
              height,
              backgroundColor: item?.backgroundColor || "#e7f5ff",
              strokeColor: item?.strokeColor || "#1971c2",
              fillStyle: "solid",
              ...(item?.text || item?.label
                ? {
                    label: {
                      text: String(item.text || item.label),
                      fontSize: 16,
                    },
                  }
                : {}),
            } as ExcalidrawElementSkeleton;
          },
        );

        const created = convertToExcalidrawElements(skeletons);
        const nextElements = [
          ...api.getSceneElementsIncludingDeleted(),
          ...created,
        ];
        api.updateScene({
          elements: nextElements,
          captureUpdate: CaptureUpdateAction.IMMEDIATELY,
        });
        focusCanvasElements(api, created);
        syncIfCollaborating();

        return {
          addedCount: created.length,
          addedIds: created.map((e) => e.id),
          totalElements: api.getSceneElements().length,
        };
      });

      registerOne("clear_canvas", async () => {
        const api = requireAPI();
        api.resetScene();
        syncIfCollaborating();
        return {
          ok: true,
          totalElements: api.getSceneElements().length,
        };
      });

      registerOne("start_or_join_room", async (args) => {
        const collab = dopameBridge.collabAPI;
        if (!collab) {
          throw new Error("Collaboration controller is not ready");
        }

        if (typeof args?.roomLink === "string" && args.roomLink.trim()) {
          if (dopameBridge.openLinkInApp) {
            const parsed = await dopameBridge.openLinkInApp(args.roomLink);
            return {
              isCollaborating: true,
              roomLink: parsed.url,
              roomId: parsed.id,
            };
          }
        }

        if (
          typeof args?.roomId === "string" &&
          typeof args?.roomKey === "string"
        ) {
          const hash = `#room=${args.roomId.trim()},${args.roomKey.trim()}`;
          if (dopameBridge.openLinkInApp) {
            const parsed = await dopameBridge.openLinkInApp(hash);
            return {
              isCollaborating: true,
              roomLink: parsed.url,
              roomId: parsed.id,
            };
          }
        }

        if (collab.isCollaborating() && collab.getActiveRoomLink()) {
          return {
            isCollaborating: true,
            roomLink: collab.getActiveRoomLink(),
          };
        }

        await collab.startCollaboration(null);
        const roomLink = collab.getActiveRoomLink() || window.location.href;
        const parsed = parseDopameLink(roomLink);
        if (parsed) {
          await recordLinkHistory({
            kind: "room",
            hash: parsed.hash,
            url: parsed.url,
            elementCount: dopameBridge.excalidrawAPI?.getSceneElements().length,
          });
        }
        return {
          isCollaborating: true,
          roomLink,
          roomId: parsed?.id || null,
        };
      });

      registerOne("stop_collaboration", async () => {
        const collab = dopameBridge.collabAPI;
        if (!collab) {
          throw new Error("Collaboration controller is not ready");
        }
        if (!collab.isCollaborating()) {
          return {
            isCollaborating: false,
            retainedElements:
              dopameBridge.excalidrawAPI?.getSceneElements().length ?? 0,
          };
        }
        await (collab.stopCollaboration as any)(true, true);
        return {
          isCollaborating: collab.isCollaborating(),
          retainedElements:
            dopameBridge.excalidrawAPI?.getSceneElements().length ?? 0,
        };
      });

      registerOne("create_share_link", async () => {
        if (!dopameBridge.createShareLink) {
          throw new Error("Share link exporter is not ready");
        }
        const url = await dopameBridge.createShareLink();
        return {
          url,
          hash: new URL(url).hash,
        };
      });

      registerOne("open_link", async (args) => {
        const link = typeof args?.link === "string" ? args.link.trim() : "";
        if (!link) {
          throw new Error("link is required");
        }
        if (!dopameBridge.openLinkInApp) {
          throw new Error("Link opener is not ready");
        }
        const parsed = await dopameBridge.openLinkInApp(link);
        return {
          ok: true,
          kind: parsed.kind,
          id: parsed.id,
          url: parsed.url,
        };
      });

      registerOne("generate_diagram_from_outline", async (args) => {
        const api = requireAPI();
        const outline =
          typeof args?.outline === "string" ? args.outline.trim() : "";
        if (!outline) {
          throw new Error("outline is required");
        }
        const layout: DiagramLayout =
          args?.layout === "vertical" || args?.layout === "mindmap"
            ? args.layout
            : "horizontal";

        const existing = api.getSceneElements();
        let originX = 120;
        let originY = 120;
        if (existing.length > 0 && !args?.replaceExisting) {
          const maxY = Math.max(...existing.map((e) => e.y + e.height));
          originY = Math.round(maxY + 120);
        }

        const { elements: built, spec } = buildExcalidrawDiagram(outline, {
          layout,
          originX,
          originY,
        });
        if (built.length === 0) {
          throw new Error("Could not parse any nodes from outline");
        }

        const nextElements = args?.replaceExisting
          ? built
          : [...api.getSceneElementsIncludingDeleted(), ...built];

        api.updateScene({
          elements: nextElements,
          captureUpdate: CaptureUpdateAction.IMMEDIATELY,
        });
        focusCanvasElements(api, built);
        syncIfCollaborating();

        return {
          nodeCount: spec.nodes.length,
          edgeCount: spec.edges.length,
          addedElements: built.length,
          totalElements: api.getSceneElements().length,
        };
      });

      registerOne("save_local_snapshot", async (args) => {
        const api = requireAPI();
        const name =
          typeof args?.name === "string" && args.name.trim()
            ? args.name.trim()
            : `Snapshot ${new Date().toLocaleTimeString()}`;
        const note = typeof args?.note === "string" ? args.note.trim() : "";
        const elements = api.getSceneElements();
        const appState = api.getAppState();
        const files = api.getFiles();

        const res = await fetch("/api/dopame/snapshots", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name,
            note,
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
          throw new Error(`Failed to save snapshot (${res.status})`);
        }
        const json = (await res.json()) as { snapshot: any };
        notifyDopameToast(`Saved snapshot "${json.snapshot.name}"`, "success");
        return json.snapshot;
      });

      registerOne("list_local_snapshots", async () => {
        const res = await fetch("/api/dopame/snapshots");
        if (!res.ok) {
          throw new Error(`Failed to list snapshots (${res.status})`);
        }
        return await res.json();
      });

      registerOne("restore_local_snapshot", async (args) => {
        const api = requireAPI();
        const snapshotId =
          typeof args?.snapshotId === "string" ? args.snapshotId.trim() : "";
        if (!snapshotId) {
          throw new Error("snapshotId is required");
        }
        const res = await fetch(
          `/api/dopame/snapshots/${encodeURIComponent(snapshotId)}`,
        );
        if (!res.ok) {
          throw new Error(`Snapshot not found (${res.status})`);
        }
        const { snapshot } = (await res.json()) as { snapshot: any };
        const filesObj = snapshot.files || {};
        const fileList = Object.values(filesObj) as BinaryFileData[];
        if (fileList.length > 0) {
          api.addFiles(fileList);
        }
        api.updateScene({
          elements: snapshot.elements || [],
          appState: snapshot.appState
            ? {
                viewBackgroundColor: snapshot.appState.viewBackgroundColor,
                gridSize: snapshot.appState.gridSize,
              }
            : undefined,
          captureUpdate: CaptureUpdateAction.IMMEDIATELY,
        });
        focusCanvasElements(api);
        syncIfCollaborating();
        notifyDopameToast(`Restored snapshot "${snapshot.name}"`, "success");
        return {
          ok: true,
          id: snapshot.id,
          name: snapshot.name,
          elementCount: api.getSceneElements().length,
          fileCount: fileList.length,
        };
      });

      registerOne("export_canvas_markdown_outline", async () => {
        const api = requireAPI();
        const report = analyzeCanvasStructure(
          api.getSceneElements(),
          api.getName(),
        );
        return {
          totalElements: report.totalElements,
          countsByType: report.countsByType,
          warnings: report.warnings,
          markdown: report.markdown,
        };
      });
    } catch {
      // Not inside Dopame host runtime
    }
  })();

  return () => {
    cancelled = true;
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // ignore
      }
    }
    disposers.length = 0;
  };
}
