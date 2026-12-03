import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const UPSTREAM = path.join(ROOT, "upstream");
const WORK = path.join(ROOT, ".work", "excalidraw");
const BUILD_PUBLIC = path.join(ROOT, ".dopame-build", "public");
const EXTENSIONS_SRC = path.join(ROOT, "src", "client-extensions");

function log(msg: string) {
  console.log(`[prepare-excalidraw] ${msg}`);
}

function replaceOnce(
  filePath: string,
  target: string,
  replacement: string,
  label: string,
) {
  const content = fs.readFileSync(filePath, "utf8");
  if (!content.includes(target)) {
    throw new Error(`Patch target not found (${label}) in ${filePath}`);
  }
  const updated = content.replace(target, replacement);
  fs.writeFileSync(filePath, updated, "utf8");
}

function copyUpstream() {
  if (!fs.existsSync(path.join(UPSTREAM, "excalidraw-app"))) {
    throw new Error(
      "upstream/ submodule is missing. Run: git submodule update --init --recursive --depth 1",
    );
  }
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.mkdirSync(WORK, { recursive: true });

  const copyEntries = [
    "excalidraw-app",
    "packages",
    "public",
    "scripts",
    "package.json",
    "tsconfig.json",
  ];
  for (const entry of copyEntries) {
    const src = path.join(UPSTREAM, entry);
    const dst = path.join(WORK, entry);
    if (!fs.existsSync(src)) {
      continue;
    }
    fs.cpSync(src, dst, {
      recursive: true,
      filter: (srcPath) => {
        const base = path.basename(srcPath);
        if (
          base === ".git" ||
          base === "node_modules" ||
          base === "__snapshots__" ||
          base === "tests"
        ) {
          return false;
        }
        return true;
      },
    });
  }
}

function linkNodeModules() {
  const rootNM = path.join(ROOT, "node_modules");
  const workNM = path.join(WORK, "node_modules");
  fs.rmSync(workNM, { recursive: true, force: true });
  fs.mkdirSync(workNM, { recursive: true });

  for (const entry of fs.readdirSync(rootNM)) {
    if (entry === ".bin") {
      fs.symlinkSync(path.join(rootNM, ".bin"), path.join(workNM, ".bin"));
      continue;
    }
    if (entry.startsWith("@")) {
      const scopeSrc = path.join(rootNM, entry);
      const scopeDst = path.join(workNM, entry);
      fs.mkdirSync(scopeDst, { recursive: true });
      for (const pkg of fs.readdirSync(scopeSrc)) {
        fs.symlinkSync(path.join(scopeSrc, pkg), path.join(scopeDst, pkg));
      }
      continue;
    }
    fs.symlinkSync(path.join(rootNM, entry), path.join(workNM, entry));
  }

  // Link workspace @excalidraw/* packages to .work/excalidraw/packages/*
  const exScope = path.join(workNM, "@excalidraw");
  fs.mkdirSync(exScope, { recursive: true });
  const packagesDir = path.join(WORK, "packages");
  for (const dirName of fs.readdirSync(packagesDir)) {
    const pkgJsonPath = path.join(packagesDir, dirName, "package.json");
    if (!fs.existsSync(pkgJsonPath)) {
      continue;
    }
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as {
      name?: string;
    };
    if (pkg.name?.startsWith("@excalidraw/")) {
      const sub = pkg.name.slice("@excalidraw/".length);
      const linkPath = path.join(exScope, sub);
      fs.rmSync(linkPath, { recursive: true, force: true });
      fs.symlinkSync(path.join(packagesDir, dirName), linkPath);
    }
  }
}

function installExtensions() {
  const dopameDir = path.join(WORK, "excalidraw-app", "dopame");
  fs.mkdirSync(dopameDir, { recursive: true });
  fs.cpSync(EXTENSIONS_SRC, dopameDir, { recursive: true });

  // Copy shared pure-JS AES-GCM + SHA-1 crypto module into @excalidraw/excalidraw
  fs.copyFileSync(
    path.join(ROOT, "src", "crypto.ts"),
    path.join(WORK, "packages", "excalidraw", "data", "dopameCrypto.ts"),
  );
}

function patchCryptoAndHttp() {
  // 1. Replace WebCrypto AES-GCM with @noble/ciphers AES-128-GCM for plain http://acde.local
  const encryptionFile = path.join(
    WORK,
    "packages",
    "excalidraw",
    "data",
    "encryption.ts",
  );
  fs.writeFileSync(
    encryptionFile,
    `import { blobToArrayBuffer } from "./arrayBuffer";
import {
  IV_LENGTH_BYTES,
  createIV,
  decryptBytes,
  encryptBytes,
  generateEncryptionKey as generateNobleKey,
  importKeyBytes,
  type DopameAesKey,
} from "./dopameCrypto";

export { IV_LENGTH_BYTES, createIV };

export const generateEncryptionKey = async <
  T extends "string" | "cryptoKey" = "string",
>(
  returnAs?: T,
): Promise<T extends "cryptoKey" ? CryptoKey : string> => {
  return (await generateNobleKey(returnAs)) as unknown as T extends "cryptoKey"
    ? CryptoKey
    : string;
};

export const getCryptoKey = async (key: string, _usage?: KeyUsage) => {
  const raw = importKeyBytes(key);
  const wrapped: DopameAesKey = { __dopameKey: true, raw, k: key };
  return wrapped as unknown as CryptoKey;
};

export const encryptData = async (
  key: string | CryptoKey,
  data: Uint8Array<ArrayBuffer> | ArrayBuffer | Blob | File | string,
): Promise<{ encryptedBuffer: ArrayBuffer; iv: Uint8Array<ArrayBuffer> }> => {
  const bytes: Uint8Array =
    typeof data === "string"
      ? new TextEncoder().encode(data)
      : data instanceof Uint8Array
      ? data
      : data instanceof Blob
      ? new Uint8Array(await blobToArrayBuffer(data))
      : new Uint8Array(data);

  return encryptBytes(key as unknown as string | DopameAesKey, bytes);
};

export const decryptData = async (
  iv: Uint8Array<ArrayBuffer>,
  encrypted: Uint8Array<ArrayBuffer> | ArrayBuffer,
  privateKey: string,
): Promise<ArrayBuffer> => {
  return decryptBytes(iv, encrypted, privateKey);
};
`,
    "utf8",
  );

  // 2. Replace crypto.subtle.digest("SHA-1") in blob.ts with @noble/hashes sha1
  const blobFile = path.join(
    WORK,
    "packages",
    "excalidraw",
    "data",
    "blob.ts",
  );
  replaceOnce(
    blobFile,
    `import { blobToArrayBuffer } from "./arrayBuffer";`,
    `import { blobToArrayBuffer } from "./arrayBuffer";\nimport { sha1Hex } from "./dopameCrypto";`,
    "blob.ts import sha1Hex",
  );
  replaceOnce(
    blobFile,
    `export const generateIdFromFile = async (file: File): Promise<FileId> => {
  try {
    const hashBuffer = await window.crypto.subtle.digest(
      "SHA-1",
      await blobToArrayBuffer(file),
    );
    return bytesToHexString(new Uint8Array(hashBuffer)) as FileId;
  } catch (error: any) {
    console.error(error);
    // length 40 to align with the HEX length of SHA-1 (which is 160 bit)
    return nanoid(40) as FileId;
  }
};`,
    `export const generateIdFromFile = async (file: File): Promise<FileId> => {
  try {
    const buf = await blobToArrayBuffer(file);
    return sha1Hex(buf) as FileId;
  } catch {
    return nanoid(40) as FileId;
  }
};`,
    "blob.ts generateIdFromFile",
  );

  // 3. Silence non-fatal clipboard.writeText console.error over plain HTTP before execCommand fallback
  const clipboardFile = path.join(
    WORK,
    "packages",
    "excalidraw",
    "clipboard.ts",
  );
  replaceOnce(
    clipboardFile,
    `    try {
      // NOTE: doesn't work on FF on non-HTTPS domains, or when document
      // not focused
      await navigator.clipboard.writeText(plainTextEntry[1]);
      return;
    } catch (error: any) {
      console.error(error);
    }`,
    `    try {
      await navigator.clipboard.writeText(plainTextEntry[1]);
      return;
    } catch {
      // Fallback to execCommand("copy") cleanly without emitting console.error
    }`,
    "clipboard.ts silent fallback",
  );
}

function patchLocalStorageBackend() {
  // 1. Replace Firebase SDK wrapper with empty stub
  fs.writeFileSync(
    path.join(WORK, "excalidraw-app", "data", "firebaseSDK.ts"),
    `// Firebase SDK removed for local Dopame OS backend persistence.\nexport {};\n`,
    "utf8",
  );

  // 2. Replace excalidraw-app/data/firebase.ts with local /api/v2/rooms & /api/v2/files backend adapter
  fs.writeFileSync(
    path.join(WORK, "excalidraw-app", "data", "firebase.ts"),
    `import { reconcileElements } from "@excalidraw/excalidraw";
import { MIME_TYPES, toBrandedType } from "@excalidraw/common";
import { decompressData } from "@excalidraw/excalidraw/data/encode";
import {
  encryptData,
  decryptData,
} from "@excalidraw/excalidraw/data/encryption";
import { restoreElements } from "@excalidraw/excalidraw/data/restore";
import { getSceneVersion } from "@excalidraw/element";

import type { RemoteExcalidrawElement } from "@excalidraw/excalidraw/data/reconcile";
import type {
  ExcalidrawElement,
  FileId,
  OrderedExcalidrawElement,
} from "@excalidraw/element/types";
import type {
  AppState,
  BinaryFileData,
  BinaryFileMetadata,
  DataURL,
} from "@excalidraw/excalidraw/types";

import { getSyncableElements } from "./syncable";
import type Portal from "../collab/Portal";
import type { Socket } from "socket.io-client";
import type { SyncableExcalidrawElement } from "./syncable";

type LocalStoredScene = {
  roomId: string;
  sceneVersion: number;
  ivBase64: string;
  ciphertextBase64: string;
  updatedAt: number;
};

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return window.btoa(binary);
}

function base64ToUint8(b64: string): Uint8Array<ArrayBuffer> {
  const binary = window.atob(b64);
  const buf = new ArrayBuffer(binary.length);
  const view = new Uint8Array(buf);
  for (let i = 0; i < binary.length; i++) {
    view[i] = binary.charCodeAt(i);
  }
  return view;
}

function cleanFilePath(prefix: string, id?: string): string {
  const base = prefix.replace(/^\\/+|\\/+$/g, "");
  return id ? \`\${base}/\${id}\` : base;
}

export const uploadBytesToFirebase = async (
  filePath: string,
  data: Blob | Uint8Array,
) => {
  const body = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data;
  const res = await fetch(\`/api/v2/files/\${cleanFilePath(filePath)}\`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body,
  });
  if (!res.ok) {
    throw new Error(\`Local file upload failed (\${res.status})\`);
  }
  return res.json();
};

const encryptElements = async (
  key: string,
  elements: readonly ExcalidrawElement[],
): Promise<{ ciphertext: ArrayBuffer; iv: Uint8Array<ArrayBuffer> }> => {
  const json = JSON.stringify(elements);
  const encoded = new TextEncoder().encode(json);
  const { encryptedBuffer, iv } = await encryptData(key, encoded);
  return { ciphertext: encryptedBuffer, iv };
};

const decryptElements = async (
  data: LocalStoredScene,
  roomKey: string,
): Promise<readonly ExcalidrawElement[]> => {
  const ciphertext = base64ToUint8(data.ciphertextBase64);
  const iv = base64ToUint8(data.ivBase64);
  const decrypted = await decryptData(iv, ciphertext, roomKey);
  const decodedData = new TextDecoder("utf-8").decode(new Uint8Array(decrypted));
  return JSON.parse(decodedData);
};

class LocalSceneVersionCache {
  private static cache = new WeakMap<Socket, number>();
  static get = (socket: Socket) => LocalSceneVersionCache.cache.get(socket);
  static set = (
    socket: Socket,
    elements: readonly SyncableExcalidrawElement[],
  ) => {
    LocalSceneVersionCache.cache.set(socket, getSceneVersion(elements));
  };
}

export const isSavedToFirebase = (
  portal: Portal,
  elements: readonly ExcalidrawElement[],
): boolean => {
  if (portal.socket && portal.roomId && portal.roomKey) {
    const sceneVersion = getSceneVersion(elements);
    return LocalSceneVersionCache.get(portal.socket) === sceneVersion;
  }
  return true;
};

export const saveFilesToFirebase = async ({
  prefix,
  files,
}: {
  prefix: string;
  files: { id: FileId; buffer: Uint8Array }[];
}) => {
  const erroredFiles: FileId[] = [];
  const savedFiles: FileId[] = [];

  await Promise.all(
    files.map(async ({ id, buffer }) => {
      try {
        const res = await fetch(\`/api/v2/files/\${cleanFilePath(prefix, id)}\`, {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream" },
          body: buffer,
        });
        if (!res.ok) {
          throw new Error(\`HTTP \${res.status}\`);
        }
        savedFiles.push(id);
      } catch {
        erroredFiles.push(id);
      }
    }),
  );

  return { savedFiles, erroredFiles };
};

export const saveToFirebase = async (
  portal: Portal,
  elements: readonly SyncableExcalidrawElement[],
  appState: AppState,
) => {
  const { roomId, roomKey, socket } = portal;
  if (!roomId || !roomKey || !socket || isSavedToFirebase(portal, elements)) {
    return null;
  }

  let reconciledElements = elements;
  try {
    const existingRes = await fetch(
      \`/api/v2/rooms/\${encodeURIComponent(roomId)}\`,
    );
    if (existingRes.ok) {
      const prevStoredScene = (await existingRes.json()) as LocalStoredScene;
      const prevStoredElements = getSyncableElements(
        restoreElements(await decryptElements(prevStoredScene, roomKey), null),
      );
      reconciledElements = getSyncableElements(
        reconcileElements(
          elements,
          prevStoredElements as OrderedExcalidrawElement[] as RemoteExcalidrawElement[],
          appState,
        ),
      );
    }
  } catch {
    // If no previous record exists yet, save current elements directly
  }

  const sceneVersion = getSceneVersion(reconciledElements);
  const { ciphertext, iv } = await encryptElements(roomKey, reconciledElements);

  const putRes = await fetch(\`/api/v2/rooms/\${encodeURIComponent(roomId)}\`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sceneVersion,
      ivBase64: uint8ToBase64(iv),
      ciphertextBase64: uint8ToBase64(new Uint8Array(ciphertext)),
    }),
  });
  if (!putRes.ok) {
    throw new Error(\`Failed to save room (\${putRes.status})\`);
  }

  const savedScene = (await putRes.json()) as LocalStoredScene;
  const storedElements = getSyncableElements(
    restoreElements(await decryptElements(savedScene, roomKey), null),
  );

  LocalSceneVersionCache.set(socket, storedElements);
  return toBrandedType<RemoteExcalidrawElement[]>(storedElements);
};

export const flushSaveToLocalBackend = async (
  portal: Portal,
  elements: readonly SyncableExcalidrawElement[],
) => {
  const { roomId, roomKey } = portal;
  if (!roomId || !roomKey) {
    return;
  }
  try {
    const sceneVersion = getSceneVersion(elements);
    const { ciphertext, iv } = await encryptElements(roomKey, elements);
    await fetch(\`/api/v2/rooms/\${encodeURIComponent(roomId)}\`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      keepalive: true,
      body: JSON.stringify({
        sceneVersion,
        ivBase64: uint8ToBase64(iv),
        ciphertextBase64: uint8ToBase64(new Uint8Array(ciphertext)),
      }),
    });
  } catch {
    // best-effort unload flush
  }
};

export const loadFromFirebase = async (
  roomId: string,
  roomKey: string,
  socket: Socket | null,
): Promise<readonly SyncableExcalidrawElement[] | null> => {
  const res = await fetch(\`/api/v2/rooms/\${encodeURIComponent(roomId)}\`);
  if (res.status === 404) {
    return null;
  }
  if (!res.ok) {
    throw new Error(\`Failed to load room (\${res.status})\`);
  }
  const storedScene = (await res.json()) as LocalStoredScene;
  const elements = getSyncableElements(
    restoreElements(await decryptElements(storedScene, roomKey), null, {
      deleteInvisibleElements: true,
    }),
  );

  if (socket) {
    LocalSceneVersionCache.set(socket, elements);
  }

  return elements;
};

export const loadFilesFromFirebase = async (
  prefix: string,
  decryptionKey: string,
  filesIds: readonly FileId[],
) => {
  const loadedFiles: BinaryFileData[] = [];
  const erroredFiles = new Map<FileId, true>();

  await Promise.all(
    [...new Set(filesIds)].map(async (id) => {
      try {
        const response = await fetch(
          \`/api/v2/files/\${cleanFilePath(prefix, id)}\`,
        );
        if (response.status < 400) {
          const arrayBuffer = await response.arrayBuffer();
          const { data, metadata } = await decompressData<BinaryFileMetadata>(
            new Uint8Array(arrayBuffer),
            { decryptionKey },
          );
          const dataURL = new TextDecoder().decode(data) as DataURL;

          loadedFiles.push({
            mimeType: metadata.mimeType || MIME_TYPES.binary,
            id,
            dataURL,
            created: metadata?.created || Date.now(),
            lastRetrieved: metadata?.created || Date.now(),
          });
        } else {
          erroredFiles.set(id, true);
        }
      } catch {
        erroredFiles.set(id, true);
      }
    }),
  );

  return { loadedFiles, erroredFiles };
};
`,
    "utf8",
  );

  // 3. Patch excalidraw-app/data/index.ts to use local /api/v2/, replace window.alert, and log share links
  const dataIndexFile = path.join(WORK, "excalidraw-app", "data", "index.ts");
  replaceOnce(
    dataIndexFile,
    `const BACKEND_V2_GET = import.meta.env.VITE_APP_BACKEND_V2_GET_URL;
const BACKEND_V2_POST = import.meta.env.VITE_APP_BACKEND_V2_POST_URL;`,
    `import { notifyDopameToast, recordLinkHistory } from "../dopame/dopameRuntime";

const BACKEND_V2_GET = import.meta.env.VITE_APP_BACKEND_V2_GET_URL || "/api/v2/";
const BACKEND_V2_POST = import.meta.env.VITE_APP_BACKEND_V2_POST_URL || "/api/v2/post/";`,
    "data/index.ts local backend URLs",
  );
  replaceOnce(
    dataIndexFile,
    `window.alert(t("alerts.invalidEncryptionKey"));`,
    `notifyDopameToast(t("alerts.invalidEncryptionKey"), "error");`,
    "data/index.ts alert 1",
  );
  replaceOnce(
    dataIndexFile,
    `    if (!response.ok) {
      window.alert(t("alerts.importBackendFailed"));
      return {};
    }`,
    `    if (!response.ok) {
      notifyDopameToast(t("alerts.importBackendFailed"), "error");
      return {};
    }`,
    "data/index.ts alert 2",
  );
  replaceOnce(
    dataIndexFile,
    `  } catch (error: any) {
    window.alert(t("alerts.importBackendFailed"));
    console.error(error);
    return {};
  }`,
    `  } catch {
    notifyDopameToast(t("alerts.importBackendFailed"), "error");
    return {};
  }`,
    "data/index.ts alert 3",
  );
  replaceOnce(
    dataIndexFile,
    `      await saveFilesToFirebase({
        prefix: \`/files/shareLinks/\${json.id}\`,
        files: filesToUpload,
      });

      return { url: urlString, errorMessage: null };`,
    `      await saveFilesToFirebase({
        prefix: \`/files/shareLinks/\${json.id}\`,
        files: filesToUpload,
      });

      await recordLinkHistory({
        kind: "share",
        hash: url.hash,
        url: urlString,
        elementCount: elements.length,
      });

      return { url: urlString, errorMessage: null };`,
    "data/index.ts record share history",
  );
}

function patchCollabAndDialogs() {
  // 1. Patch Collab.tsx:
  //    - same-origin Socket.IO URL
  //    - fast 500ms local disk persistence + pagehide flush
  //    - async in-page confirm dialog for stopCollaboration (zero window.confirm)
  //    - replace window.alert with toast
  const collabFile = path.join(WORK, "excalidraw-app", "collab", "Collab.tsx");
  replaceOnce(
    collabFile,
    `import {
  isSavedToFirebase,
  loadFilesFromFirebase,
  loadFromFirebase,
  saveFilesToFirebase,
  saveToFirebase,
} from "../data/firebase";`,
    `import {
  flushSaveToLocalBackend,
  isSavedToFirebase,
  loadFilesFromFirebase,
  loadFromFirebase,
  saveFilesToFirebase,
  saveToFirebase,
} from "../data/firebase";
import {
  notifyDopameToast,
  openDopameConfirm,
  recordLinkHistory,
} from "../dopame/dopameRuntime";`,
    "Collab.tsx imports",
  );

  replaceOnce(
    collabFile,
    `  private onUnload = () => {
    this.destroySocketClient({ isUnload: true });
  };`,
    `  private onUnload = () => {
    if (this.isCollaborating()) {
      flushSaveToLocalBackend(
        this.portal,
        getSyncableElements(this.getSceneElementsIncludingDeleted()),
      );
    }
    this.destroySocketClient({ isUnload: true });
  };`,
    "Collab.tsx flush on unload",
  );

  replaceOnce(
    collabFile,
    `  stopCollaboration = (keepRemoteState = true) => {
    this.queueBroadcastAllElements.cancel();
    this.queueSaveToFirebase.cancel();
    this.loadImageFiles.cancel();
    this.resetErrorIndicator(true);

    this.saveCollabRoomToFirebase(
      getSyncableElements(
        this.excalidrawAPI.getSceneElementsIncludingDeleted(),
      ),
    );

    if (this.portal.socket && this.fallbackInitializationHandler) {
      this.portal.socket.off(
        "connect_error",
        this.fallbackInitializationHandler,
      );
    }

    if (!keepRemoteState) {
      LocalData.fileStorage.reset();
      this.destroySocketClient();
    } else if (window.confirm(t("alerts.collabStopOverridePrompt"))) {
      // hack to ensure that we prefer we disregard any new browser state
      // that could have been saved in other tabs while we were collaborating
      resetBrowserStateVersions();

      window.history.pushState({}, APP_NAME, window.location.origin);
      this.destroySocketClient();

      LocalData.fileStorage.reset();

      const elements = this.excalidrawAPI
        .getSceneElementsIncludingDeleted()
        .map((element) => {
          if (isImageElement(element) && element.status === "saved") {
            return newElementWith(element, { status: "pending" });
          }
          return element;
        });

      this.excalidrawAPI.updateScene({
        elements,
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    }
  };`,
    `  stopCollaboration = async (
    keepRemoteState = true,
    skipConfirm = false,
  ): Promise<boolean> => {
    this.queueBroadcastAllElements.cancel();
    this.queueSaveToFirebase.cancel();
    this.loadImageFiles.cancel();
    this.resetErrorIndicator(true);

    await this.saveCollabRoomToFirebase(
      getSyncableElements(
        this.excalidrawAPI.getSceneElementsIncludingDeleted(),
      ),
    );

    if (!keepRemoteState) {
      if (this.portal.socket && this.fallbackInitializationHandler) {
        this.portal.socket.off(
          "connect_error",
          this.fallbackInitializationHandler,
        );
      }
      LocalData.fileStorage.reset();
      this.destroySocketClient();
      return true;
    }

    const confirmed = skipConfirm
      ? true
      : await openDopameConfirm({
          title: "Stop live collaboration?",
          description: t("alerts.collabStopOverridePrompt"),
          confirmLabel: "Confirm stop session",
          cancelLabel: "Cancel",
          tone: "danger",
        });

    if (!confirmed) {
      return false;
    }

    if (this.portal.socket && this.fallbackInitializationHandler) {
      this.portal.socket.off(
        "connect_error",
        this.fallbackInitializationHandler,
      );
    }

    resetBrowserStateVersions();
    window.history.pushState({}, APP_NAME, window.location.origin);
    this.destroySocketClient();
    LocalData.fileStorage.reset();

    const elements = this.excalidrawAPI
      .getSceneElementsIncludingDeleted()
      .map((element) => {
        if (isImageElement(element) && element.status === "saved") {
          return newElementWith(element, { status: "pending" });
        }
        return element;
      });

    this.excalidrawAPI.updateScene({
      elements,
      captureUpdate: CaptureUpdateAction.NEVER,
    });
    LocalData.save(
      elements,
      this.excalidrawAPI.getAppState(),
      this.excalidrawAPI.getFiles(),
      () => {},
    );
    LocalData.flushSave();
    return true;
  };`,
    "Collab.tsx async stopCollaboration with in-page dialog",
  );

  replaceOnce(
    collabFile,
    `    } catch (error) {
      window.alert(t("alerts.decryptFailed"));
      console.error(error);
      return {
        type: WS_SUBTYPES.INVALID_RESPONSE,
      };
    }`,
    `    } catch {
      notifyDopameToast(t("alerts.decryptFailed"), "error");
      return {
        type: WS_SUBTYPES.INVALID_RESPONSE,
      };
    }`,
    "Collab.tsx decryptPayload toast",
  );

  replaceOnce(
    collabFile,
    `        socketIOClient(import.meta.env.VITE_APP_WS_SERVER_URL, {
          transports: ["websocket", "polling"],
        }),`,
    `        socketIOClient(
          import.meta.env.VITE_APP_WS_SERVER_URL || window.location.origin,
          {
            transports: ["websocket", "polling"],
          },
        ),`,
    "Collab.tsx same-origin socketIOClient",
  );

  replaceOnce(
    collabFile,
    `    this.setActiveRoomLink(window.location.href);

    return scenePromise;`,
    `    const roomLink = getCollaborationLink({ roomId, roomKey });
    this.setActiveRoomLink(roomLink);
    recordLinkHistory({
      kind: "room",
      hash: \`#room=\${roomId},\${roomKey}\`,
      url: roomLink,
      elementCount: this.excalidrawAPI.getSceneElements().length,
    });

    return scenePromise;`,
    "Collab.tsx activeRoomLink and history",
  );

  replaceOnce(
    collabFile,
    `  queueSaveToFirebase = throttle(
    () => {
      if (this.portal.socketInitialized) {
        this.saveCollabRoomToFirebase(
          getSyncableElements(
            this.excalidrawAPI.getSceneElementsIncludingDeleted(),
          ),
        );
      }
    },
    SYNC_FULL_SCENE_INTERVAL_MS,
    { leading: false },
  );`,
    `  queueSaveToFirebase = throttle(
    () => {
      if (this.portal.socketInitialized) {
        this.saveCollabRoomToFirebase(
          getSyncableElements(
            this.excalidrawAPI.getSceneElementsIncludingDeleted(),
          ),
        );
      }
    },
    500,
    { leading: false, trailing: true },
  );`,
    "Collab.tsx fast local room persistence throttle",
  );

  // 2. Patch Portal.tsx so once an image upload finishes (status -> saved), room state immediately persists & broadcasts!
  const portalFile = path.join(WORK, "excalidraw-app", "collab", "Portal.tsx");
  replaceOnce(
    portalFile,
    `    if (isChanged) {
      this.collab.excalidrawAPI.updateScene({
        elements: newElements,
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    }`,
    `    if (isChanged) {
      this.collab.excalidrawAPI.updateScene({
        elements: newElements,
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      this.collab.syncElements(newElements);
    }`,
    "Portal.tsx sync after image file saved",
  );

  // 3. Patch ShareDialog.tsx to await async stopCollaboration
  const shareDialogFile = path.join(
    WORK,
    "excalidraw-app",
    "share",
    "ShareDialog.tsx",
  );
  replaceOnce(
    shareDialogFile,
    `          onClick={() => {
            trackEvent("share", "room closed");
            collabAPI.stopCollaboration();
            if (!collabAPI.isCollaborating()) {
              handleClose();
            }
          }}`,
    `          onClick={async () => {
            trackEvent("share", "room closed");
            const stopped = await collabAPI.stopCollaboration();
            if (stopped || !collabAPI.isCollaborating()) {
              handleClose();
            }
          }}`,
    "ShareDialog.tsx await stopCollaboration",
  );

  // 4. Patch library.ts window.confirm and LibraryMenuHeaderContent window.alert
  const libraryFile = path.join(
    WORK,
    "packages",
    "excalidraw",
    "data",
    "library.ts",
  );
  replaceOnce(
    libraryFile,
    `          if (
            !prompt ||
            window.confirm(
              t("alerts.confirmAddLibrary", {
                numShapes: nextItems.length,
              }),
            )
          ) {`,
    `          const confirmFn = (window as any).__dopameConfirm as
            | ((opts: { title: string; description: string; confirmLabel?: string }) => Promise<boolean>)
            | undefined;
          const allowed =
            !prompt ||
            (confirmFn
              ? await confirmFn({
                  title: "Add to library?",
                  description: t("alerts.confirmAddLibrary", {
                    numShapes: nextItems.length,
                  }),
                  confirmLabel: "Add to library",
                })
              : true);
          if (allowed) {`,
    "library.ts remove window.confirm",
  );

  const libHeaderFile = path.join(
    WORK,
    "packages",
    "excalidraw",
    "components",
    "LibraryMenuHeaderContent.tsx",
  );
  replaceOnce(
    libHeaderFile,
    `onError={(error) => window.alert(error)}`,
    `onError={(error) => {
            const toastFn = (window as any).__dopameToast as
              | ((msg: string, tone?: string) => void)
              | undefined;
            if (toastFn) toastFn(String(error), "error");
          }}`,
    "LibraryMenuHeaderContent.tsx remove window.alert",
  );
}

function patchAppAndUI() {
  // 0. Replace TopErrorBoundary.tsx to drop @sentry/browser dependency
  fs.writeFileSync(
    path.join(WORK, "excalidraw-app", "components", "TopErrorBoundary.tsx"),
    `import Trans from "@excalidraw/excalidraw/components/Trans";
import { t } from "@excalidraw/excalidraw/i18n";
import React from "react";

interface TopErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
  localStorage: string;
}

export class TopErrorBoundary extends React.Component<
  any,
  TopErrorBoundaryState
> {
  state: TopErrorBoundaryState = {
    hasError: false,
    errorMessage: "",
    localStorage: "",
  };

  render() {
    return this.state.hasError ? this.errorSplash() : this.props.children;
  }

  componentDidCatch(error: Error) {
    const _localStorage: any = {};
    for (const [key, value] of Object.entries({ ...localStorage })) {
      try {
        _localStorage[key] = JSON.parse(value);
      } catch {
        _localStorage[key] = value;
      }
    }
    this.setState({
      hasError: true,
      errorMessage: error?.message || "Unexpected error",
      localStorage: JSON.stringify(_localStorage),
    });
  }

  private errorSplash() {
    return (
      <div className="ErrorSplash excalidraw">
        <div className="ErrorSplash-messageContainer">
          <div className="ErrorSplash-paragraph bigger align-center">
            <Trans
              i18nKey="errorSplash.headingMain"
              button={(el) => (
                <button type="button" onClick={() => window.location.reload()}>
                  {el}
                </button>
              )}
            />
          </div>
          <div className="ErrorSplash-paragraph align-center">
            {this.state.errorMessage}
          </div>
          <div className="ErrorSplash-paragraph align-center">
            <Trans
              i18nKey="errorSplash.clearCanvasMessage"
              button={(el) => (
                <button
                  type="button"
                  onClick={() => {
                    localStorage.clear();
                    window.location.reload();
                  }}
                >
                  {el}
                </button>
              )}
            />
          </div>
          <div className="ErrorSplash-paragraph">
            <div className="ErrorSplash-details">
              <label>{t("errorSplash.sceneContent")}</label>
              <textarea rows={5} readOnly={true} value={this.state.localStorage} />
            </div>
          </div>
        </div>
      </div>
    );
  }
}
`,
    "utf8",
  );

  // 1. Clean AppSidebar.tsx (remove Excalidraw+ promotional tabs)
  fs.writeFileSync(
    path.join(WORK, "excalidraw-app", "components", "AppSidebar.tsx"),
    `import { DefaultSidebar } from "@excalidraw/excalidraw";

export const AppSidebar = () => {
  return <DefaultSidebar />;
};
`,
    "utf8",
  );

  // 2. Add explicit aria-labels to DefaultSidebar icon-only tab triggers for System Agent accessibility
  const defaultSidebarFile = path.join(
    WORK,
    "packages",
    "excalidraw",
    "components",
    "DefaultSidebar.tsx",
  );
  replaceOnce(
    defaultSidebarFile,
    `                <Sidebar.TabTrigger tab={CANVAS_SEARCH_TAB}>
                  {searchIcon}
                </Sidebar.TabTrigger>
                <Sidebar.TabTrigger tab={LIBRARY_SIDEBAR_TAB}>
                  {LibraryIcon}
                </Sidebar.TabTrigger>`,
    `                <Sidebar.TabTrigger tab={CANVAS_SEARCH_TAB} aria-label="Search canvas" title="Search canvas">
                  {searchIcon}
                </Sidebar.TabTrigger>
                <Sidebar.TabTrigger tab={LIBRARY_SIDEBAR_TAB} aria-label="Library" title="Library">
                  {LibraryIcon}
                </Sidebar.TabTrigger>`,
    "DefaultSidebar.tsx aria-labels",
  );

  // 3. Clean AppMainMenu.tsx: remove Excalidraw+ commercial links, add Dopame Link & Studio entries
  fs.writeFileSync(
    path.join(WORK, "excalidraw-app", "components", "AppMainMenu.tsx"),
    `import { LinkIcon } from "@excalidraw/excalidraw/components/icons";
import { MainMenu } from "@excalidraw/excalidraw/index";
import { Wand2 } from "lucide-react";
import React from "react";

import type { Theme } from "@excalidraw/element/types";

import { LanguageList } from "../app-language/LanguageList";
import { dopameBridge } from "../dopame/dopameRuntime";

export const AppMainMenu: React.FC<{
  onCollabDialogOpen: () => any;
  isCollaborating: boolean;
  isCollabEnabled: boolean;
  theme: Theme | "system";
  refresh: () => void;
}> = React.memo((props) => {
  return (
    <MainMenu>
      <MainMenu.DefaultItems.LoadScene />
      <MainMenu.DefaultItems.SaveToActiveFile />
      <MainMenu.DefaultItems.Export />
      <MainMenu.DefaultItems.SaveAsImage />
      {props.isCollabEnabled && (
        <MainMenu.DefaultItems.LiveCollaborationTrigger
          isCollaborating={props.isCollaborating}
          onSelect={() => props.onCollabDialogOpen()}
        />
      )}
      <MainMenu.Item
        icon={LinkIcon}
        onSelect={() => dopameBridge.openLinkModal?.()}
      >
        Open Room or Share Link
      </MainMenu.Item>
      <MainMenu.Item
        icon={<Wand2 size={16} />}
        onSelect={() => dopameBridge.openStudioTab?.("links")}
      >
        Dopame Studio
      </MainMenu.Item>
      <MainMenu.DefaultItems.CommandPalette className="highlighted" />
      <MainMenu.DefaultItems.SearchMenu />
      <MainMenu.DefaultItems.Help />
      <MainMenu.DefaultItems.ClearCanvas />
      <MainMenu.Separator />
      <MainMenu.DefaultItems.Preferences />
      <MainMenu.DefaultItems.ToggleTheme allowSystemTheme theme={props.theme} />
      <MainMenu.ItemCustom>
        <LanguageList style={{ width: "100%" }} />
      </MainMenu.ItemCustom>
      <MainMenu.DefaultItems.ChangeCanvasBackground />
    </MainMenu>
  );
});
`,
    "utf8",
  );

  // 4. Clean AppWelcomeScreen.tsx: remove Excalidraw+ sign-up promo link
  const welcomeFile = path.join(
    WORK,
    "excalidraw-app",
    "components",
    "AppWelcomeScreen.tsx",
  );
  replaceOnce(
    welcomeFile,
    `          {!isExcalidrawPlusSignedUser && (
            <WelcomeScreen.Center.MenuItemLink
              href={\`\${
                import.meta.env.VITE_APP_PLUS_LP
              }/plus?utm_source=excalidraw&utm_medium=app&utm_content=welcomeScreenGuest\`}
              shortcut={null}
              icon={loginIcon}
            >
              {t("labels.signUp")}
            </WelcomeScreen.Center.MenuItemLink>
          )}`,
    ``,
    "AppWelcomeScreen.tsx remove Excalidraw+ sign-up promo",
  );

  // 5. Patch App.tsx to wire DopameStudio, OpenLinkModal, ConfirmPortal, ToastPortal, acde:actions, acde:window, and clean TopRightUI
  const appFile = path.join(WORK, "excalidraw-app", "App.tsx");
  replaceOnce(
    appFile,
    `import { AppSidebar } from "./components/AppSidebar";`,
    `import { AppSidebar } from "./components/AppSidebar";
import {
  DopameConfirmPortal,
  DopameOpenLinkModal,
  DopameStudioSidebar,
  DopameToastPortal,
  DopameTopBarActions,
  type StudioTab,
} from "./dopame/DopameStudio";
import { registerDopameActions } from "./dopame/dopameActions";
import {
  attachDopameWindowRequestListener,
  dopameBridge,
  focusCanvasElements,
  notifyDopameToast,
  openDopameConfirm,
  parseDopameLink,
} from "./dopame/dopameRuntime";`,
    "App.tsx import Dopame extensions",
  );

  replaceOnce(
    appFile,
    `const initializeScene = async (opts: {
  collabAPI: CollabAPI | null;
  excalidrawAPI: ExcalidrawImperativeAPI;
}): Promise<`,
    `const initializeScene = async (opts: {
  collabAPI: CollabAPI | null;
  excalidrawAPI: ExcalidrawImperativeAPI;
  skipOverwriteConfirm?: boolean;
}): Promise<`,
    "App.tsx initializeScene opts",
  );

  replaceOnce(
    appFile,
    `      // otherwise, prompt whether user wants to override current scene
      (await openConfirmModal(shareableLinkConfirmDialog))`,
    `      // otherwise, prompt whether user wants to override current scene
      opts.skipOverwriteConfirm ||
      (await openConfirmModal(shareableLinkConfirmDialog))`,
    "App.tsx skipOverwriteConfirm support",
  );

  replaceOnce(
    appFile,
    `  const [latestShareableLink, setLatestShareableLink] = useState<string | null>(
    null,
  );`,
    `  const [latestShareableLink, setLatestShareableLink] = useState<string | null>(
    null,
  );
  const [openLinkModalOpen, setOpenLinkModalOpen] = useState(false);
  const [studioTab, setStudioTab] = useState<StudioTab>("links");`,
    "App.tsx Dopame state hooks",
  );

  replaceOnce(
    appFile,
    `  const onCollabDialogOpen = useCallback(
    () => setShareDialogState({ isOpen: true, type: "collaborationOnly" }),
    [setShareDialogState],
  );`,
    `  const onCollabDialogOpen = useCallback(
    () => setShareDialogState({ isOpen: true, type: "collaborationOnly" }),
    [setShareDialogState],
  );

  const openStudioSidebar = useCallback(
    (tab?: StudioTab) => {
      if (tab) {
        setStudioTab(tab);
      }
      excalidrawAPI?.toggleSidebar({
        name: "dopame-studio",
        force: tab ? true : undefined,
      });
    },
    [excalidrawAPI],
  );

  const openLinkInApp = useCallback(
    async (rawLink: string) => {
      const parsed = parseDopameLink(rawLink);
      if (!parsed) {
        throw new Error("Invalid Excalidraw link format");
      }
      if (!excalidrawAPI) {
        throw new Error("Editor is not ready");
      }

      if (collabAPI?.isCollaborating()) {
        await (collabAPI.stopCollaboration as any)(false, true);
      }

      window.history.replaceState({}, APP_NAME, parsed.url);
      excalidrawAPI.updateScene({ appState: { isLoading: true } });

      const data = await initializeScene({
        collabAPI,
        excalidrawAPI,
        skipOverwriteConfirm: true,
      });

      if (data.scene) {
        excalidrawAPI.updateScene({
          elements: restoreElements(data.scene.elements, null, {
            repairBindings: true,
          }),
          appState: restoreAppState(
            {
              ...data.scene.appState,
              isLoading: false,
            },
            excalidrawAPI.getAppState(),
          ),
          captureUpdate: CaptureUpdateAction.IMMEDIATELY,
        });
      } else {
        excalidrawAPI.updateScene({ appState: { isLoading: false } });
      }

      // Load room or shareLink image files right after scene elements are mounted
      if (data.scene) {
        if (collabAPI?.isCollaborating() && data.scene.elements) {
          const { loadedFiles, erroredFiles } =
            await collabAPI.fetchImageFilesFromFirebase({
              elements: data.scene.elements,
              forceFetchFiles: true,
            });
          if (loadedFiles.length) {
            excalidrawAPI.addFiles(loadedFiles);
          }
          updateStaleImageStatuses({
            excalidrawAPI,
            erroredFiles,
            elements: excalidrawAPI.getSceneElementsIncludingDeleted(),
          });
        } else if (data.isExternalScene) {
          const fileIds =
            data.scene.elements?.reduce((acc, element) => {
              if (isInitializedImageElement(element)) {
                return acc.concat(element.fileId);
              }
              return acc;
            }, [] as FileId[]) || [];
          if (fileIds.length) {
            const { loadedFiles, erroredFiles } = await loadFilesFromFirebase(
              \`\${FIREBASE_STORAGE_PREFIXES.shareLinkFiles}/\${data.id}\`,
              data.key,
              fileIds,
            );
            if (loadedFiles.length) {
              excalidrawAPI.addFiles(loadedFiles);
            }
            updateStaleImageStatuses({
              excalidrawAPI,
              erroredFiles,
              elements: excalidrawAPI.getSceneElementsIncludingDeleted(),
            });
          }
        }
      }

      if (data.scene?.elements?.length) {
        focusCanvasElements(excalidrawAPI);
      }

      return parsed;
    },
    [collabAPI, excalidrawAPI],
  );

  useEffect(() => {
    (window as any).__dopameConfirm = openDopameConfirm;
    (window as any).__dopameToast = notifyDopameToast;
    dopameBridge.excalidrawAPI = excalidrawAPI;
    dopameBridge.collabAPI = collabAPI;
    dopameBridge.openLinkInApp = openLinkInApp;
    dopameBridge.openStudioTab = (tab) => openStudioSidebar(tab);
    dopameBridge.openLinkModal = () => setOpenLinkModalOpen(true);
    dopameBridge.createShareLink = async () => {
      if (!excalidrawAPI) {
        throw new Error("Editor is not ready");
      }
      const elements = excalidrawAPI.getSceneElements();
      if (elements.length === 0) {
        throw new Error(t("alerts.cannotExportEmptyCanvas"));
      }
      const appState = excalidrawAPI.getAppState();
      const files = excalidrawAPI.getFiles();
      const { url, errorMessage } = await exportToBackend(
        elements,
        {
          ...appState,
          viewBackgroundColor: appState.exportBackground
            ? appState.viewBackgroundColor
            : getDefaultAppState().viewBackgroundColor,
        },
        files,
      );
      if (errorMessage || !url) {
        throw new Error(errorMessage || "Could not create shareable link");
      }
      return url;
    };
  }, [excalidrawAPI, collabAPI, openLinkInApp, openStudioSidebar]);

  useEffect(() => {
    if (!excalidrawAPI) {
      return;
    }
    const disposeActions = registerDopameActions();
    const disposeWinReq = attachDopameWindowRequestListener((hash) => {
      openLinkInApp(hash).catch((err) => {
        notifyDopameToast(err?.message || "Failed to open link", "error");
      });
    });
    return () => {
      disposeActions();
      disposeWinReq();
    };
  }, [excalidrawAPI, openLinkInApp]);`,
    "App.tsx Dopame lifecycle & openLinkInApp",
  );

  // Disable remote Google Fonts fetches so offline mode never errors
  replaceOnce(
    appFile,
    `      <Excalidraw
        fontProviders={fontProviders}`,
    `      <Excalidraw`,
    "App.tsx disable remote Google font provider",
  );

  // Replace Excalidraw+ promo banner in top-right with Dopame TopBar actions
  replaceOnce(
    appFile,
    `            {!isCollaborating && (
              <Region.Item collapse="hide" priority={1} mobile="hide">
                <ExcalidrawPlusPromoBanner
                  isSignedIn={isExcalidrawPlusSignedUser}
                />
              </Region.Item>
            )}`,
    `            <Region.Item priority={20}>
              <DopameTopBarActions
                onOpenLinkModal={() => setOpenLinkModalOpen(true)}
                onOpenStudio={() => openStudioSidebar()}
              />
            </Region.Item>`,
    "App.tsx top-right Dopame toolbar",
  );

  // Mount DopameStudioSidebar, OpenLinkModal, ConfirmPortal, ToastPortal
  replaceOnce(
    appFile,
    `        <AppSidebar />`,
    `        <AppSidebar />
        <DopameStudioSidebar
          activeTab={studioTab}
          onSelectTab={setStudioTab}
          onOpenLinkModal={() => setOpenLinkModalOpen(true)}
        />
        <DopameOpenLinkModal
          open={openLinkModalOpen}
          onClose={() => setOpenLinkModalOpen(false)}
        />
        <DopameConfirmPortal />
        <DopameToastPortal />`,
    "App.tsx mount Dopame Studio & portals",
  );

  // Await async stopCollaboration in CommandPalette
  replaceOnce(
    appFile,
    `              perform: () => {
                if (collabAPI) {
                  collabAPI.stopCollaboration();
                  if (!collabAPI.isCollaborating()) {
                    setShareDialogState({ isOpen: false });
                  }
                }
              },`,
    `              perform: async () => {
                if (collabAPI) {
                  const stopped = await collabAPI.stopCollaboration();
                  if (stopped || !collabAPI.isCollaborating()) {
                    setShareDialogState({ isOpen: false });
                  }
                }
              },`,
    "App.tsx await stopCollaboration in CommandPalette",
  );

  // Remove Excalidraw+ action from OverwriteConfirmDialog
  replaceOnce(
    appFile,
    `          {excalidrawAPI && (
            <OverwriteConfirmDialog.Action
              title={t("overwriteConfirm.action.excalidrawPlus.title")}
              actionLabel={t("overwriteConfirm.action.excalidrawPlus.button")}
              onClick={() => {
                exportToExcalidrawPlus(
                  excalidrawAPI.getSceneElements(),
                  excalidrawAPI.getAppState(),
                  excalidrawAPI.getFiles(),
                  excalidrawAPI.getName(),
                );
              }}
            >
              {t("overwriteConfirm.action.excalidrawPlus.description")}
            </OverwriteConfirmDialog.Action>
          )}`,
    ``,
    "App.tsx remove Excalidraw+ OverwriteConfirm action",
  );

  // Remove ExportToExcalidrawPlus custom export card
  replaceOnce(
    appFile,
    `              renderCustomUI: excalidrawAPI
                ? (elements, appState, files) => {
                    return (
                      <ExportToExcalidrawPlus
                        elements={elements}
                        appState={appState}
                        files={files}
                        name={excalidrawAPI.getName()}
                        onError={(error) => {
                          excalidrawAPI?.updateScene({
                            appState: {
                              errorMessage: error.message,
                            },
                          });
                        }}
                        onSuccess={() => {
                          excalidrawAPI.updateScene({
                            appState: { openDialog: null },
                          });
                        }}
                      />
                    );
                  }
                : undefined,`,
    `              renderCustomUI: undefined,`,
    "App.tsx disable ExportToExcalidrawPlus UI",
  );

  // Accessibility improvements for System Agent: ensure MainMenu trigger and Share trigger always expose explicit accessible names
  const mainMenuCompFile = path.join(
    WORK,
    "packages",
    "excalidraw",
    "components",
    "main-menu",
    "MainMenu.tsx",
  );
  replaceOnce(
    mainMenuCompFile,
    `              data-testid="main-menu-trigger"
              className="main-menu-trigger"`,
    `              data-testid="main-menu-trigger"
              className="main-menu-trigger"
              aria-label="Main menu"
              title="Main menu"`,
    "MainMenu trigger accessible name",
  );

  const liveCollabBtnFile = path.join(
    WORK,
    "packages",
    "excalidraw",
    "components",
    "live-collaboration",
    "LiveCollaborationTrigger.tsx",
  );
  replaceOnce(
    liveCollabBtnFile,
    `      title={t("labels.liveCollaboration")}`,
    `      aria-label={t("labels.share")}
      title={t("labels.liveCollaboration")}`,
    "LiveCollaborationTrigger accessible name",
  );
}

function patchBuildAndAssets() {
  // 1. Clean excalidraw-app/index.tsx: drop PWA ServiceWorker & Sentry
  fs.writeFileSync(
    path.join(WORK, "excalidraw-app", "index.tsx"),
    `import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import ExcalidrawApp from "./App";

performance.mark("excalidraw:app-start");
window.__EXCALIDRAW_SHA__ = "dopame-local";
const rootElement = document.getElementById("root")!;
const root = createRoot(rootElement);
root.render(
  <StrictMode>
    <ExcalidrawApp />
  </StrictMode>,
);
`,
    "utf8",
  );

  // 2. Clean excalidraw-app/index.html: remove Google Fonts CDN, SimpleAnalytics, Excalidraw+ redirect
  fs.writeFileSync(
    path.join(WORK, "excalidraw-app", "index.html"),
    `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Excalidraw</title>
    <meta
      name="viewport"
      content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover, shrink-to-fit=no"
    />
    <meta name="theme-color" content="#121212" />
    <script>
      try {
        function setTheme(theme) {
          if (theme === "dark") {
            document.documentElement.classList.add("dark");
          } else {
            document.documentElement.classList.remove("dark");
          }
        }
        function getTheme() {
          const theme = window.localStorage.getItem("excalidraw-theme");
          if (theme && theme === "system") {
            return window.matchMedia("(prefers-color-scheme: dark)").matches
              ? "dark"
              : "light";
          }
          return theme || "light";
        }
        setTheme(getTheme());
      } catch {}
    </script>
    <style>
      html.dark {
        background-color: #121212;
        color: #fff;
      }
      body,
      html {
        margin: 0;
        width: 100%;
        height: 100%;
        overflow: hidden;
      }
      .visually-hidden {
        position: absolute !important;
        height: 1px;
        width: 1px;
        overflow: hidden;
        clip: rect(1px, 1px, 1px, 1px);
        white-space: nowrap;
        user-select: none;
      }
      #root {
        height: 100%;
      }
    </style>
    <script>
      window.EXCALIDRAW_ASSET_PATH = "/";
    </script>
    <link
      rel="stylesheet"
      href="../packages/excalidraw/fonts/fonts.css"
      type="text/css"
    />
    <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png" />
    <link rel="icon" type="image/png" sizes="16x16" href="/favicon-16x16.png" />
  </head>
  <body>
    <noscript>You need to enable JavaScript to run this app.</noscript>
    <header>
      <h1 class="visually-hidden">Excalidraw</h1>
    </header>
    <div id="root"></div>
    <script type="module" src="index.tsx"></script>
  </body>
</html>
`,
    "utf8",
  );

  // 3. Patch scripts/woff2/woff2-vite-plugins.js so fonts load 100% locally without DigitalOcean CDN
  fs.writeFileSync(
    path.join(WORK, "scripts", "woff2", "woff2-vite-plugins.js"),
    `module.exports.woff2BrowserPlugin = () => {
  return {
    name: "woff2BrowserPlugin",
    enforce: "pre",
    transform(code, id) {
      if (id.endsWith("/excalidraw/fonts/fonts.css")) {
        return \`
@font-face {
  font-family: "Assistant";
  src: url(../fonts/Assistant/Assistant-Regular.woff2) format("woff2");
  font-weight: 400;
  style: normal;
  display: swap;
}
@font-face {
  font-family: "Assistant";
  src: url(../fonts/Assistant/Assistant-Medium.woff2) format("woff2");
  font-weight: 500;
  style: normal;
  display: swap;
}
@font-face {
  font-family: "Assistant";
  src: url(../fonts/Assistant/Assistant-SemiBold.woff2) format("woff2");
  font-weight: 600;
  style: normal;
  display: swap;
}
@font-face {
  font-family: "Assistant";
  src: url(../fonts/Assistant/Assistant-Bold.woff2) format("woff2");
  font-weight: 700;
  style: normal;
  display: swap;
}
\`;
      }
      return null;
    },
  };
};
`,
    "utf8",
  );

  // 4. Write clean production .env.production for Dopame local backend
  fs.writeFileSync(
    path.join(WORK, ".env.production"),
    `MODE="production"
VITE_APP_BACKEND_V2_GET_URL=/api/v2/
VITE_APP_BACKEND_V2_POST_URL=/api/v2/post/
VITE_APP_WS_SERVER_URL=
VITE_APP_ENABLE_TRACKING=false
VITE_APP_DISABLE_SENTRY=true
VITE_APP_DISABLE_PREVENT_UNLOAD=true
VITE_APP_ENABLE_ESLINT=false
VITE_APP_COLLAPSE_OVERLAY=false
VITE_APP_DEBUG_ENABLE_TEXT_CONTAINER_BOUNDING_BOX=false
`,
    "utf8",
  );

  // 5. Write streamlined vite.config.mts (no VitePWA, no Sitemap, no eslint checker, acde:* externalized)
  fs.writeFileSync(
    path.join(WORK, "excalidraw-app", "vite.config.mts"),
    `import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import svgrPlugin from "vite-plugin-svgr";
import { ViteEjsPlugin } from "vite-plugin-ejs";
import { createHtmlPlugin } from "vite-plugin-html";
import { woff2BrowserPlugin } from "../scripts/woff2/woff2-vite-plugins";

const dopameAcdeExternalPlugin = () => ({
  name: "dopame-acde-external",
  enforce: "pre" as const,
  resolveId(id: string) {
    if (id.startsWith("acde:")) {
      return { id, external: true };
    }
    return null;
  },
});

export default defineConfig({
  envDir: "../",
  publicDir: "../public",
  css: {
    preprocessorOptions: {
      scss: {
        api: "modern-compiler",
      },
    },
  },
  resolve: {
    conditions: ["excalidraw-source"],
  },
  build: {
    outDir: path.resolve(__dirname, "../../../.dopame-build/public"),
    emptyOutDir: true,
    sourcemap: false,
    assetsInlineLimit: 0,
    rollupOptions: {
      output: {
        assetFileNames(chunkInfo) {
          if (chunkInfo?.name?.endsWith(".woff2")) {
            const family = chunkInfo.name.split("-")[0];
            return \`fonts/\${family}/[name][extname]\`;
          }
          return "assets/[name]-[hash][extname]";
        },
        manualChunks(id) {
          if (
            id.includes("packages/excalidraw/locales") &&
            id.match(/en.json|percentages.json/) === null
          ) {
            const index = id.indexOf("locales/");
            return \`locales/\${id.substring(index + 8)}\`;
          }
          if (id.includes("@codemirror/") || id.includes("@lezer/")) {
            return "codemirror.chunk";
          }
        },
      },
    },
  },
  plugins: [
    dopameAcdeExternalPlugin(),
    woff2BrowserPlugin(),
    react(),
    svgrPlugin(),
    ViteEjsPlugin(),
    createHtmlPlugin({ minify: true }),
  ],
});
`,
    "utf8",
  );
}

function buildFrontend() {
  fs.mkdirSync(BUILD_PUBLIC, { recursive: true });
  const viteBin = path.join(ROOT, "node_modules", ".bin", "vite");
  log("Building patched Excalidraw SPA with Vite...");
  execFileSync(viteBin, ["build"], {
    cwd: path.join(WORK, "excalidraw-app"),
    stdio: "inherit",
    env: {
      ...process.env,
      NODE_ENV: "production",
    },
  });
}

function main() {
  log("Copying upstream Excalidraw into .work/excalidraw...");
  copyUpstream();
  log("Linking workspace packages and root node_modules...");
  linkNodeModules();
  log("Installing Dopame client extensions...");
  installExtensions();
  log("Patching crypto & HTTP compatibility...");
  patchCryptoAndHttp();
  log("Patching Firebase -> local ACDE_APP_DATA persistence...");
  patchLocalStorageBackend();
  log("Patching collaboration, image sync, and in-page dialogs...");
  patchCollabAndDialogs();
  log("Patching UI, accessibility, and Dopame Studio integration...");
  patchAppAndUI();
  log("Patching build config & offline fonts...");
  patchBuildAndAssets();
  buildFrontend();
  log(`Done! Output ready in ${BUILD_PUBLIC}`);
}

main();
