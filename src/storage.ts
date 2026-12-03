import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface StoredRoomRecord {
  roomId: string;
  sceneVersion: number;
  ivBase64: string;
  ciphertextBase64: string;
  updatedAt: number;
}

export interface SnapshotSummary {
  id: string;
  name: string;
  note: string;
  elementCount: number;
  fileCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface StoredSnapshot extends SnapshotSummary {
  elements: unknown[];
  appState: Record<string, unknown>;
  files: Record<string, unknown>;
}

export interface LinkHistoryEntry {
  id: string;
  kind: "room" | "share";
  label: string;
  hash: string;
  url: string;
  elementCount?: number;
  updatedAt: number;
}

const SAFE_SEGMENT_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function assertSafeSegment(segment: string, fieldName: string): string {
  if (!SAFE_SEGMENT_RE.test(segment)) {
    throw new Error(`Invalid ${fieldName}`);
  }
  return segment;
}

function atomicWriteFile(filePath: string, data: string | Uint8Array): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2, 8)}.tmp`;
  fs.writeFileSync(tmpPath, data);
  fs.renameSync(tmpPath, filePath);
}

export class LocalExcalidrawStorage {
  readonly rootDir: string;
  readonly roomsDir: string;
  readonly filesDir: string;
  readonly sharesDir: string;
  readonly snapshotsDir: string;
  readonly historyFile: string;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
    this.roomsDir = path.join(this.rootDir, "rooms");
    this.filesDir = path.join(this.rootDir, "files");
    this.sharesDir = path.join(this.rootDir, "shares");
    this.snapshotsDir = path.join(this.rootDir, "snapshots");
    this.historyFile = path.join(this.rootDir, "history.json");
    for (const dir of [
      this.roomsDir,
      this.filesDir,
      this.sharesDir,
      this.snapshotsDir,
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  private roomPath(roomId: string): string {
    return path.join(this.roomsDir, `${assertSafeSegment(roomId, "roomId")}.json`);
  }

  getRoom(roomId: string): StoredRoomRecord | null {
    const target = this.roomPath(roomId);
    if (!fs.existsSync(target)) {
      return null;
    }
    try {
      return JSON.parse(fs.readFileSync(target, "utf8")) as StoredRoomRecord;
    } catch {
      return null;
    }
  }

  saveRoom(
    roomId: string,
    payload: {
      sceneVersion: number;
      ivBase64: string;
      ciphertextBase64: string;
    },
  ): StoredRoomRecord {
    const safeId = assertSafeSegment(roomId, "roomId");
    const existing = this.getRoom(safeId);
    if (
      existing &&
      typeof existing.sceneVersion === "number" &&
      typeof payload.sceneVersion === "number" &&
      payload.sceneVersion < existing.sceneVersion
    ) {
      // Prevent stale client overwrites when a newer version is already stored
      return existing;
    }
    const record: StoredRoomRecord = {
      roomId: safeId,
      sceneVersion: Number(payload.sceneVersion) || 0,
      ivBase64: String(payload.ivBase64 || ""),
      ciphertextBase64: String(payload.ciphertextBase64 || ""),
      updatedAt: Date.now(),
    };
    atomicWriteFile(this.roomPath(safeId), JSON.stringify(record));
    return record;
  }

  private resolveSafeFilePath(relPath: string): string {
    const cleaned = relPath
      .replace(/^\/+/, "")
      .split("/")
      .filter(Boolean);
    if (cleaned.length < 2 || cleaned.length > 6) {
      throw new Error("Invalid file storage path");
    }
    for (const part of cleaned) {
      assertSafeSegment(part, "file path segment");
    }
    const resolved = path.resolve(this.filesDir, ...cleaned);
    if (!resolved.startsWith(this.filesDir + path.sep)) {
      throw new Error("Path traversal blocked");
    }
    return `${resolved}.bin`;
  }

  saveFile(relPath: string, buffer: Uint8Array): void {
    const target = this.resolveSafeFilePath(relPath);
    atomicWriteFile(target, buffer);
  }

  getFile(relPath: string): Buffer | null {
    const target = this.resolveSafeFilePath(relPath);
    if (!fs.existsSync(target)) {
      return null;
    }
    return fs.readFileSync(target);
  }

  private sharePath(shareId: string): string {
    return path.join(this.sharesDir, `${assertSafeSegment(shareId, "shareId")}.bin`);
  }

  createShare(buffer: Uint8Array): string {
    const id = crypto.randomBytes(10).toString("hex");
    atomicWriteFile(this.sharePath(id), buffer);
    return id;
  }

  getShare(shareId: string): Buffer | null {
    const target = this.sharePath(shareId);
    if (!fs.existsSync(target)) {
      return null;
    }
    return fs.readFileSync(target);
  }

  private snapshotPath(id: string): string {
    return path.join(
      this.snapshotsDir,
      `${assertSafeSegment(id, "snapshotId")}.json`,
    );
  }

  listSnapshots(): SnapshotSummary[] {
    if (!fs.existsSync(this.snapshotsDir)) {
      return [];
    }
    const items: SnapshotSummary[] = [];
    for (const file of fs.readdirSync(this.snapshotsDir)) {
      if (!file.endsWith(".json")) {
        continue;
      }
      try {
        const raw = JSON.parse(
          fs.readFileSync(path.join(this.snapshotsDir, file), "utf8"),
        ) as StoredSnapshot;
        items.push({
          id: raw.id,
          name: raw.name,
          note: raw.note || "",
          elementCount: raw.elementCount ?? (Array.isArray(raw.elements) ? raw.elements.length : 0),
          fileCount: raw.fileCount ?? (raw.files ? Object.keys(raw.files).length : 0),
          createdAt: raw.createdAt || Date.now(),
          updatedAt: raw.updatedAt || raw.createdAt || Date.now(),
        });
      } catch {
        // ignore corrupted files
      }
    }
    return items.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getSnapshot(id: string): StoredSnapshot | null {
    const target = this.snapshotPath(id);
    if (!fs.existsSync(target)) {
      return null;
    }
    try {
      return JSON.parse(fs.readFileSync(target, "utf8")) as StoredSnapshot;
    } catch {
      return null;
    }
  }

  saveSnapshot(input: {
    id?: string;
    name: string;
    note?: string;
    elements: unknown[];
    appState?: Record<string, unknown>;
    files?: Record<string, unknown>;
  }): SnapshotSummary {
    const now = Date.now();
    const id =
      input.id && SAFE_SEGMENT_RE.test(input.id)
        ? input.id
        : `snap_${now}_${crypto.randomBytes(4).toString("hex")}`;
    const existing = this.getSnapshot(id);
    const elements = Array.isArray(input.elements) ? input.elements : [];
    const files =
      input.files && typeof input.files === "object" ? input.files : {};
    const record: StoredSnapshot = {
      id,
      name: String(input.name || "Untitled snapshot").trim().slice(0, 120),
      note: String(input.note || "").trim().slice(0, 400),
      elementCount: elements.filter(
        (el) => !(el && typeof el === "object" && (el as any).isDeleted),
      ).length,
      fileCount: Object.keys(files).length,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      elements,
      appState:
        input.appState && typeof input.appState === "object"
          ? input.appState
          : {},
      files,
    };
    atomicWriteFile(this.snapshotPath(id), JSON.stringify(record));
    return {
      id: record.id,
      name: record.name,
      note: record.note,
      elementCount: record.elementCount,
      fileCount: record.fileCount,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  deleteSnapshot(id: string): boolean {
    const target = this.snapshotPath(id);
    if (!fs.existsSync(target)) {
      return false;
    }
    fs.unlinkSync(target);
    return true;
  }

  listHistory(): LinkHistoryEntry[] {
    if (!fs.existsSync(this.historyFile)) {
      return [];
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.historyFile, "utf8"));
      if (!Array.isArray(parsed)) {
        return [];
      }
      return (parsed as LinkHistoryEntry[]).sort(
        (a, b) => b.updatedAt - a.updatedAt,
      );
    } catch {
      return [];
    }
  }

  recordHistory(entry: {
    kind: "room" | "share";
    label?: string;
    hash: string;
    url: string;
    elementCount?: number;
  }): LinkHistoryEntry {
    const existing = this.listHistory();
    const normalizedHash = entry.hash.startsWith("#")
      ? entry.hash
      : `#${entry.hash}`;
    const now = Date.now();
    const match = existing.find((item) => item.hash === normalizedHash);
    const id =
      match?.id ||
      `${entry.kind}_${now}_${crypto.randomBytes(3).toString("hex")}`;
    const nextItem: LinkHistoryEntry = {
      id,
      kind: entry.kind,
      label:
        (entry.label || match?.label || "").trim().slice(0, 120) ||
        (entry.kind === "room"
          ? `Collab Room (${normalizedHash.slice(6, 14)})`
          : `Share Snapshot (${normalizedHash.slice(6, 14)})`),
      hash: normalizedHash,
      url: entry.url,
      elementCount: entry.elementCount ?? match?.elementCount,
      updatedAt: now,
    };
    const filtered = existing.filter((item) => item.hash !== normalizedHash);
    const updated = [nextItem, ...filtered].slice(0, 50);
    atomicWriteFile(this.historyFile, JSON.stringify(updated, null, 2));
    return nextItem;
  }

  deleteHistory(id: string): boolean {
    const existing = this.listHistory();
    const next = existing.filter((item) => item.id !== id);
    if (next.length === existing.length) {
      return false;
    }
    atomicWriteFile(this.historyFile, JSON.stringify(next, null, 2));
    return true;
  }

  stats(): { rooms: number; shares: number; snapshots: number; history: number } {
    const countExt = (dir: string, ext: string) =>
      fs.existsSync(dir)
        ? fs.readdirSync(dir).filter((f) => f.endsWith(ext)).length
        : 0;
    return {
      rooms: countExt(this.roomsDir, ".json"),
      shares: countExt(this.sharesDir, ".bin"),
      snapshots: countExt(this.snapshotsDir, ".json"),
      history: this.listHistory().length,
    };
  }
}
