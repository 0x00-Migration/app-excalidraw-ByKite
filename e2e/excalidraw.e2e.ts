import { Acde, E2eRun, expect, test, type AppWindow } from "acdev/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PROJECT_ROOT = path.resolve(import.meta.dir, "..");

// Valid 16x16 Excalidraw-indigo PNG (verified zlib + CRC32) for local image upload, sync & persistence testing
const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGPITL1NEmIY1TCqYfhqAAB/JqkQcMEA5gAAAABJRU5ErkJggg==";

type CanvasSummary = {
  title: string;
  totalElements: number;
  countsByType: Record<string, number>;
  imageCount: number;
  theme: string;
  gridModeEnabled: boolean;
  isCollaborating: boolean;
  activeRoomLink: string | null;
  collaboratorCount: number;
  remotePointerCount: number;
  texts: string[];
};

function persistentEnv(rootDir: string): Record<string, string> {
  const storageDir = path.join(rootDir, "storage");
  fs.mkdirSync(storageDir, { recursive: true });
  return {
    ...E2eRun.env(rootDir),
    ACDE_STORAGE: storageDir,
  };
}

function createMinimalDesktopDir(rootDir: string): string {
  const deskDir = path.join(rootDir, "desk");
  fs.mkdirSync(deskDir, { recursive: true });
  fs.writeFileSync(
    path.join(deskDir, "acde.config.jsonc"),
    JSON.stringify(
      {
        type: "desktop",
        id: "excalidraw-sync-desk",
        label: "excalidraw-sync-desk",
        entry: "index.html",
        services: {},
        apps: [],
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.writeFileSync(
    path.join(deskDir, "index.html"),
    "<!doctype html><html><head><meta charset='utf-8'><title>desk</title></head><body></body></html>\n",
    "utf8",
  );
  return deskDir;
}

async function callAction<T = any>(
  sess: Acde,
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const res = await sess.action("excalidraw", name, args);
  if (!res || !("ok" in res) || !res.ok) {
    throw new Error(`Action "${name}" failed: ${JSON.stringify(res)}`);
  }
  return res.output as T;
}

async function readWindowSummary(win: AppWindow): Promise<CanvasSummary | null> {
  return await win.evaluate<CanvasSummary | null>(
    `typeof window.__dopameReadCanvasSummary === "function" ? window.__dopameReadCanvasSummary() : null`,
  );
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 25000;
  const intervalMs = opts.intervalMs ?? 200;
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) {
        return val;
      }
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `Timed out waiting for ${opts.label || "condition"}${
      lastErr ? `: ${String(lastErr)}` : ""
    }`,
  );
}

async function waitForEditorReady(win: AppWindow): Promise<void> {
  await waitFor(
    async () => {
      const summary = await readWindowSummary(win);
      const hasCanvas = await win.evaluate<boolean>(
        `Boolean(document.querySelector(".excalidraw") && document.querySelector("canvas.interactive"))`,
      );
      return Boolean(summary && hasCanvas);
    },
    { timeoutMs: 30000, label: "Excalidraw editor mount" },
  );
}

async function pasteSamplePngIntoCanvas(
  win: AppWindow,
  filename = "sample.png",
): Promise<boolean> {
  return await win.evaluate<boolean>(`(async () => {
    const b64 = ${JSON.stringify(SAMPLE_PNG_BASE64)};
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const file = new File([bytes], ${JSON.stringify(filename)}, { type: "image/png" });
    const dt = new DataTransfer();
    dt.items.add(file);
    const target = document.querySelector(".excalidraw") || document.body;
    const evt = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    window.dispatchEvent(evt);
    if (!evt.defaultPrevented) {
      target.dispatchEvent(evt);
    }
    return true;
  })()`);
}

async function assertNoConsoleErrors(
  win: AppWindow,
  label: string,
): Promise<void> {
  const result = await win.console({ level: "error" });
  const entries = (result?.entries || []).filter((e: any) => {
    const text = String(e?.text || e?.message || "");
    return text.trim().length > 0;
  });
  if (entries.length > 0) {
    throw new Error(
      `Unexpected console.error in ${label}: ${JSON.stringify(entries)}`,
    );
  }
}

test(
  "1) Two-window live collaboration: shape & pointer sync, local PNG image sync, and in-page stop-collab confirm",
  { timeout: 180000 },
  async ({ acde }) => {
    await acde.close();
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "exc-e2e-collab-"));
    const deskDir = createMinimalDesktopDir(rootDir);
    let session: Acde | null = null;

    try {
      session = await Acde.launch({
        dirs: [PROJECT_ROOT, deskDir],
        env: persistentEnv(rootDir),
        headless: true,
        startTimeout: 120000,
      });

      // Open Window 1
      const win1 = await session.open("excalidraw", { timeout: 30000 });
      await waitForEditorReady(win1);

      // Open Window 2 cleanly via our in-app "New Window" button (acde:open with newWindow: true)
      const allowOpenPromise = session
        .allow({ app: "excalidraw", capability: "open", timeout: 5000 })
        .catch(() => null);
      await win1.getByRole("button", { name: "Open in new window" }).click();
      await allowOpenPromise;

      await expect
        .poll(
          async () =>
            (await session!.windows()).filter((w) => w.app === "excalidraw")
              .length,
          { timeout: 20000 },
        )
        .toBe(2);

      const allWins = (await session.windows()).filter(
        (w) => w.app === "excalidraw",
      );
      const win1Info = await win1.info();
      const win2Info = allWins.find((w) => w.id !== win1Info.id);
      expect(win2Info).toBeDefined();
      const win2 = session.window({ id: win2Info!.id });
      await win2.waitFor({ state: "open", timeout: 20000 });
      await waitForEditorReady(win2);

      // Start live collaboration session in Window 1 via real UI (Share -> Start session)
      await win1.getByRole("button", { name: "Share", exact: true }).click();
      await win1.getByRole("button", { name: "Start session" }).click();

      const roomLink = await waitFor(
        async () => {
          const s = await readWindowSummary(win1);
          return s?.isCollaborating && s.activeRoomLink?.includes("#room=")
            ? s.activeRoomLink
            : null;
        },
        { timeoutMs: 20000, label: "Window 1 live room started" },
      );

      // Close Share dialog in Window 1 cleanly by clicking modal backdrop outside the dialog
      await win1.mouse.click(20, 20);
      await waitFor(
        async () =>
          await win1.evaluate<boolean>(`!document.querySelector(".Modal")`),
        { timeoutMs: 8000, label: "Share dialog closed in Window 1" },
      );

      // Window 2 joins the same room using our in-app Open Link modal (no browser address bar!)
      await win2.getByRole("button", { name: "Open room or share link" }).click();
      await win2.getByLabel("Excalidraw Link or Hash").fill(roomLink);
      await win2.getByRole("button", { name: "Open Link", exact: true }).click();

      // Wait for both windows to connect in the same room with 2 collaborators
      await waitFor(
        async () => {
          const s1 = await readWindowSummary(win1);
          const s2 = await readWindowSummary(win2);
          return Boolean(
            s1?.isCollaborating &&
              s2?.isCollaborating &&
              s1.collaboratorCount >= 2 &&
              s2.collaboratorCount >= 2,
          );
        },
        { timeoutMs: 25000, label: "2 collaborators joined same room" },
      );

      // Checklist #1 (part A): Focus Window 1, select Rectangle tool via UI button, and draw a real rectangle with mouse drag
      await win1.getByRole("button", { name: "Rectangle" }).click();
      await win1.mouse.move(260, 220);
      await win1.mouse.down();
      await win1.mouse.move(460, 340, { steps: 8 });
      await win1.mouse.up();

      // Verify Window 1 created the rectangle and Window 2 receives BOTH the rectangle AND remote pointer coordinates live!
      try {
        await waitFor(
          async () => {
            await win1.mouse.move(320, 250, { steps: 4 });
            await win1.mouse.move(440, 310, { steps: 4 });
            const s1 = await readWindowSummary(win1);
            const s2 = await readWindowSummary(win2);
            return Boolean(
              s1 &&
                (s1.countsByType?.rectangle || 0) >= 1 &&
                s2 &&
                (s2.countsByType?.rectangle || 0) >= 1 &&
                s2.remotePointerCount >= 1,
            );
          },
          {
            timeoutMs: 18000,
            label: "drawn rectangle and remote pointer synced live to Window 2",
          },
        );
      } catch (err) {
        console.error("[DIAG Test 1 sync]", {
          s1: await readWindowSummary(win1),
          s2: await readWindowSummary(win2),
        });
        throw err;
      }

      // Checklist #2: Insert a local PNG image in Window 1 -> verify encrypted upload & live decrypt in Window 2
      await pasteSamplePngIntoCanvas(win1, "collab-photo.png");

      await waitFor(
        async () => {
          const s1 = await readWindowSummary(win1);
          return Boolean(
            s1 && s1.imageCount >= 1 && (s1.countsByType?.image || 0) >= 1,
          );
        },
        { timeoutMs: 15000, label: "PNG image inserted in Window 1" },
      );

      await waitFor(
        async () => {
          const s2 = await readWindowSummary(win2);
          return Boolean(
            s2 && s2.imageCount >= 1 && (s2.countsByType?.image || 0) >= 1,
          );
        },
        {
          timeoutMs: 25000,
          label: "encrypted PNG image synced and decrypted in Window 2",
        },
      );

      const countBeforeStop2 =
        (await readWindowSummary(win2))?.totalElements ?? 0;

      // Checklist #5: Stop collaboration in Window 1 via UI -> accessible in-page confirm dialog
      await win1.getByRole("button", { name: "Share", exact: true }).click();
      await win1.getByRole("button", { name: "Stop session" }).click();

      await expect(win1.getByRole("alertdialog")).toBeVisible({
        timeout: 10000,
      });

      // Clicking Cancel must keep collaboration active
      await win1.getByRole("button", { name: "Cancel" }).click();
      expect((await readWindowSummary(win1))?.isCollaborating).toBe(true);

      // Confirm stopping session
      await win1.getByRole("button", { name: "Stop session" }).click();
      await win1.getByRole("button", { name: "Confirm stop session" }).click();

      await waitFor(
        async () => (await readWindowSummary(win1))?.isCollaborating === false,
        { timeoutMs: 10000, label: "Window 1 stopped collaboration" },
      );

      // Window 1 retains its rectangle + image after stopping collaboration
      const afterStop1 = await readWindowSummary(win1);
      expect(afterStop1?.countsByType?.rectangle).toBeGreaterThanOrEqual(1);
      expect(afterStop1?.countsByType?.image).toBeGreaterThanOrEqual(1);

      // Draw another shape in Window 1 after stopping -> must NOT sync to Window 2
      await win1.getByRole("button", { name: "Ellipse" }).click();
      await win1.mouse.move(540, 240);
      await win1.mouse.down();
      await win1.mouse.move(680, 350, { steps: 6 });
      await win1.mouse.up();

      await waitFor(
        async () =>
          ((await readWindowSummary(win1))?.countsByType?.ellipse || 0) >= 1,
        { timeoutMs: 10000, label: "post-stop ellipse drawn in Window 1" },
      );

      await new Promise((r) => setTimeout(r, 1200));
      const summary2After = await readWindowSummary(win2);
      expect(summary2After?.countsByType?.ellipse || 0).toBe(0);
      expect(summary2After?.totalElements).toBe(countBeforeStop2);

      await assertNoConsoleErrors(win1, "Window 1");
      await assertNoConsoleErrors(win2, "Window 2");
    } finally {
      if (session && !session.closed) {
        await session.close();
      }
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  },
);

test(
  "2) Cold-restart persistence: room drawing + embedded PNG image + dark theme survive full shutdown",
  { timeout: 180000 },
  async ({ acde }) => {
    await acde.close();
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "exc-e2e-persist-"));
    const env = persistentEnv(rootDir);

    let savedRoomLink = "";
    let s1: Acde | null = null;
    let s2: Acde | null = null;

    try {
      // Session 1: Create room, add shape + PNG image, switch theme to dark, verify persisted, shut down completely
      s1 = await Acde.launch({
        dirs: [PROJECT_ROOT],
        env,
        headless: true,
        startTimeout: 120000,
      });
      const win1 = s1.window("excalidraw");
      await win1.waitFor({ state: "open", timeout: 30000 });
      await waitForEditorReady(win1);

      const roomRes = await callAction<{
        isCollaborating: boolean;
        roomLink: string;
      }>(s1, "start_or_join_room");
      savedRoomLink = roomRes.roomLink;
      expect(savedRoomLink).toContain("#room=");

      await callAction(s1, "add_shapes", {
        shapes: [
          {
            type: "diamond",
            text: "Persistent Room Diamond",
            x: 200,
            y: 180,
          },
        ],
      });

      await pasteSamplePngIntoCanvas(win1, "persisted-room-img.png");

      const roomId = savedRoomLink.split("#room=")[1].split(",")[0];
      await waitFor(
        async () => {
          const ok = await win1.evaluate<boolean>(`(async () => {
            const res = await fetch("/api/v2/rooms/${roomId}");
            return res.ok;
          })()`);
          const s = await readWindowSummary(win1);
          return Boolean(
            ok &&
              s &&
              s.texts.includes("Persistent Room Diamond") &&
              s.imageCount >= 1 &&
              (s.countsByType?.image || 0) >= 1,
          );
        },
        { timeoutMs: 25000, label: "room & image persisted to backend" },
      );

      // Give post-upload 500ms room save throttle time to commit image "saved" status to disk
      await new Promise((r) => setTimeout(r, 1400));

      // Change user theme setting to Dark via Main Menu
      await win1.getByRole("button", { name: "Main menu" }).click();
      await win1.getByRole("radio", { name: /Dark/i }).click();
      await waitFor(
        async () =>
          await win1.evaluate<boolean>(
            `window.localStorage.getItem("excalidraw-theme") === "dark"`,
          ),
        { timeoutMs: 5000, label: "dark theme saved to localStorage" },
      );

      await assertNoConsoleErrors(win1, "Cold-restart Session 1");
      await s1.close();
      s1 = null;

      // Session 2: Cold launch fresh Dopame session reusing exact same ACDE_APP_DATA & ACDE_STORAGE
      s2 = await Acde.launch({
        dirs: [PROJECT_ROOT],
        env,
        headless: true,
        startTimeout: 120000,
      });
      const win2 = s2.window("excalidraw");
      await win2.waitFor({ state: "open", timeout: 30000 });
      await waitForEditorReady(win2);

      // Dark theme setting survived full shutdown!
      const beforeJoin = await callAction<CanvasSummary>(
        s2,
        "get_canvas_summary",
      );
      expect(beforeJoin.theme).toBe("dark");

      // Rejoin the exact same room link via in-app Open Link modal
      await win2.getByRole("button", { name: "Open room or share link" }).click();
      await win2.getByLabel("Excalidraw Link or Hash").fill(savedRoomLink);
      await win2.getByRole("button", { name: "Open Link", exact: true }).click();

      // Verify both shape and embedded PNG image are restored intact from disk!
      await waitFor(
        async () => {
          const s = await readWindowSummary(win2);
          return Boolean(
            s &&
              s.isCollaborating &&
              s.texts.includes("Persistent Room Diamond") &&
              s.imageCount >= 1 &&
              (s.countsByType?.image || 0) >= 1,
          );
        },
        { timeoutMs: 25000, label: "cold-restart room shape + PNG restored" },
      );

      await assertNoConsoleErrors(win2, "Cold-restart Session 2");
    } finally {
      if (s1 && !s1.closed) await s1.close();
      if (s2 && !s2.closed) await s2.close();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  },
);

test(
  "3) Read-only share link round-trip (with PNG), all 4 Studio features, all 13 acde:actions, and Pass 2 stability",
  { timeout: 180000 },
  async ({ acde }) => {
    await acde.close();
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "exc-e2e-full-"));
    let session: Acde | null = null;

    try {
      session = await Acde.launch({
        dirs: [PROJECT_ROOT],
        env: persistentEnv(rootDir),
        headless: true,
        startTimeout: 120000,
      });

      const win = session.window("excalidraw");
      await win.waitFor({ state: "open", timeout: 30000 });
      await waitForEditorReady(win);

      // -------- PASS 1 --------
      await callAction(session, "add_shapes", {
        shapes: [
          {
            type: "rectangle",
            text: "Share Snapshot Card",
            x: 160,
            y: 140,
            width: 240,
            height: 90,
          },
        ],
      });
      await pasteSamplePngIntoCanvas(win, "share-link-image.png");
      await waitFor(
        async () => {
          const s = await readWindowSummary(win);
          return Boolean(
            s && s.imageCount >= 1 && (s.countsByType?.image || 0) >= 1,
          );
        },
        { timeoutMs: 15000, label: "PNG ready before share link export" },
      );

      // Checklist #4: Export read-only share link -> clear canvas -> open link in-app -> full scene + image restored!
      const shareRes = await callAction<{ url: string; hash: string }>(
        session,
        "create_share_link",
      );
      expect(shareRes.url).toContain("#json=");
      const shareUrl = shareRes.url;

      await callAction(session, "clear_canvas");
      const emptySummary = await callAction<CanvasSummary>(
        session,
        "get_canvas_summary",
      );
      expect(emptySummary.totalElements).toBe(0);

      await win.getByRole("button", { name: "Open room or share link" }).click();
      await win.getByLabel("Excalidraw Link or Hash").fill(shareUrl);
      await win.getByRole("button", { name: "Open Link", exact: true }).click();

      await waitFor(
        async () => {
          const s = await readWindowSummary(win);
          return Boolean(
            s &&
              s.texts.includes("Share Snapshot Card") &&
              s.imageCount >= 1 &&
              (s.countsByType?.image || 0) >= 1,
          );
        },
        { timeoutMs: 20000, label: "read-only share link restored shape + PNG" },
      );

      // Verify all 4 Dopame Studio features in the real UI
      await win.getByRole("button", { name: "Open Dopame Studio panel" }).click();

      // Feature 1: Links & Rooms Hub shows recorded share link
      await waitFor(
        async () =>
          await win.evaluate<boolean>(
            `document.body.innerText.includes("Recent Rooms & Shares (1)") && document.body.innerText.includes("Share")`,
          ),
        { timeoutMs: 10000, label: "Studio Links history populated" },
      );

      // Feature 2: Local Snapshots (save -> clear -> restore with image!)
      await win.getByRole("tab", { name: "Snapshots" }).click();
      await win.getByLabel("Snapshot Name").fill("Milestone Alpha");
      await win.getByLabel("Note (optional)").fill("Includes shape and PNG");
      await win.getByRole("button", { name: "Save Snapshot" }).click();
      await waitFor(
        async () =>
          await win.evaluate<boolean>(
            `document.body.innerText.includes("Milestone Alpha")`,
          ),
        { timeoutMs: 10000, label: "Snapshot saved in Studio list" },
      );

      await callAction(session, "clear_canvas");
      expect(
        (await callAction<CanvasSummary>(session, "get_canvas_summary"))
          .totalElements,
      ).toBe(0);

      // Reopen Dopame Studio sidebar (resetScene closes open sidebars) and restore saved snapshot
      await win.getByRole("button", { name: "Open Dopame Studio panel" }).click();
      await win.getByRole("tab", { name: "Snapshots" }).click();
      await win.getByRole("button", { name: "Restore" }).first().click();
      await waitFor(
        async () => {
          const s = await readWindowSummary(win);
          return Boolean(
            s && s.texts.includes("Share Snapshot Card") && s.imageCount >= 1,
          );
        },
        { timeoutMs: 10000, label: "Snapshot restored shape + image" },
      );

      // Feature 3: Quick Diagram Builder
      await win.getByRole("tab", { name: "Diagram" }).click();
      await win
        .getByLabel(/Diagram Outline/i)
        .fill("(Client) -> [Gateway] -> [Local Store]");
      await win.getByRole("button", { name: "Insert Diagram on Canvas" }).click();
      await waitFor(
        async () => {
          const s = await readWindowSummary(win);
          return Boolean(
            s && s.texts.includes("Gateway") && s.texts.includes("Local Store"),
          );
        },
        { timeoutMs: 10000, label: "Diagram Builder inserted connected nodes" },
      );

      // Feature 4: Canvas Structure Inspector & Markdown Outline
      await win.getByRole("tab", { name: "Outline" }).click();
      const outlineRes = await callAction<{ markdown: string }>(
        session,
        "export_canvas_markdown_outline",
      );
      expect(outlineRes.markdown).toContain("Gateway");
      expect(outlineRes.markdown).toContain("Local Store");
      expect(outlineRes.markdown).toContain("->");

      // Verify remaining acde:actions (list_elements, save_local_snapshot, list_local_snapshots, generate_diagram_from_outline)
      const listElRes = await callAction<{ total: number }>(
        session,
        "list_elements",
      );
      expect(listElRes.total).toBeGreaterThanOrEqual(4);

      const savedViaAction = await callAction<{ id: string }>(
        session,
        "save_local_snapshot",
        { name: "Action Checkpoint", note: "Saved by System Agent" },
      );
      expect(savedViaAction.id).toBeTruthy();

      const snapList = await callAction<{ snapshots: Array<{ id: string }> }>(
        session,
        "list_local_snapshots",
      );
      expect(snapList.snapshots.length).toBeGreaterThanOrEqual(2);

      const genRes = await callAction<{ nodeCount: number }>(
        session,
        "generate_diagram_from_outline",
        {
          outline: "Root\n  Branch A\n  Branch B",
          layout: "mindmap",
        },
      );
      expect(genRes.nodeCount).toBe(3);

      // Accessibility audit: zero unlabeled buttons in custom Dopame chrome
      const unlabeledButtons = await win.evaluate<string[]>(`(() => {
        const bad = [];
        for (const btn of document.querySelectorAll(".dopame-topbar-group button, .dopame-studio-sidebar button")) {
          const text = (btn.textContent || "").trim();
          const aria = (btn.getAttribute("aria-label") || btn.getAttribute("title") || "").trim();
          if (!text && !aria) bad.push(btn.outerHTML.slice(0, 120));
        }
        return bad;
      })()`);
      expect(unlabeledButtons).toEqual([]);

      // -------- PASS 2 (reuse Pass 1 persisted data & re-verify full workflow) --------
      await callAction(session, "clear_canvas");
      await callAction(session, "open_link", { link: shareUrl });
      await waitFor(
        async () => {
          const s = await readWindowSummary(win);
          return Boolean(
            s && s.texts.includes("Share Snapshot Card") && s.imageCount >= 1,
          );
        },
        { timeoutMs: 15000, label: "Pass 2 reopened Pass 1 share link" },
      );

      const pass2Room = await callAction<{ isCollaborating: boolean }>(
        session,
        "start_or_join_room",
      );
      expect(pass2Room.isCollaborating).toBe(true);
      await callAction(session, "add_shapes", {
        shapes: [
          { type: "text", text: "Pass 2 Stability Check", x: 100, y: 400 },
        ],
      });
      const stopRes = await callAction<{
        isCollaborating: boolean;
        retainedElements: number;
      }>(session, "stop_collaboration");
      expect(stopRes.isCollaborating).toBe(false);
      expect(stopRes.retainedElements).toBeGreaterThanOrEqual(2);

      const restoreRes = await callAction<{ ok: boolean; fileCount: number }>(
        session,
        "restore_local_snapshot",
        { snapshotId: savedViaAction.id },
      );
      expect(restoreRes.ok).toBe(true);
      expect(restoreRes.fileCount).toBeGreaterThanOrEqual(1);

      await assertNoConsoleErrors(win, "Pass 1 + Pass 2 full suite");
    } finally {
      if (session && !session.closed) {
        await session.close();
      }
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  },
);
