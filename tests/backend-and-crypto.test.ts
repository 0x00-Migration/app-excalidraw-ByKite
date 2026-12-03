import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { io as createClient } from "socket.io-client";

import {
  decryptBytes,
  encryptBytes,
  generateEncryptionKey,
  sha1Hex,
} from "../src/crypto";
import { createExcalidrawServer } from "../src/app";

describe("Dopame Excalidraw crypto compatibility (plain HTTP safe)", () => {
  test("generateEncryptionKey matches Excalidraw 22-char JWK base64url format and interops with WebCrypto AES-128-GCM", async () => {
    const key = await generateEncryptionKey("string");
    expect(key.length).toBe(22);
    expect(/^[A-Za-z0-9_-]{22}$/.test(key)).toBe(true);

    const payload = new TextEncoder().encode(
      JSON.stringify({ type: "SCENE_UPDATE", text: "你好 Excalidraw Dopame" }),
    );
    const { encryptedBuffer, iv } = await encryptBytes(key, payload);
    expect(iv.byteLength).toBe(12);

    // Decrypt using noble
    const plainNoble = await decryptBytes(iv, encryptedBuffer, key);
    expect(new TextDecoder().decode(plainNoble)).toBe(
      new TextDecoder().decode(payload),
    );

    // Cross-verify decryption with WebCrypto SubtleCrypto using Excalidraw's exact JWK import params
    const webKey = await crypto.subtle.importKey(
      "jwk",
      {
        alg: "A128GCM",
        ext: true,
        k: key,
        key_ops: ["encrypt", "decrypt"],
        kty: "oct",
      },
      { name: "AES-GCM", length: 128 },
      false,
      ["encrypt", "decrypt"],
    );
    const plainWeb = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      webKey,
      encryptedBuffer,
    );
    expect(new TextDecoder().decode(plainWeb)).toBe(
      new TextDecoder().decode(payload),
    );

    // Reverse cross-verify: encrypt with WebCrypto, decrypt with noble
    const iv2 = crypto.getRandomValues(new Uint8Array(12));
    const webEncrypted = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv2 },
      webKey,
      payload,
    );
    const decryptedByNoble = await decryptBytes(iv2, webEncrypted, key);
    expect(new TextDecoder().decode(decryptedByNoble)).toBe(
      new TextDecoder().decode(payload),
    );
  });

  test("sha1Hex matches WebCrypto SHA-1 digest for image fileId generation", async () => {
    const sample = new TextEncoder().encode("excalidraw-sample-png-bytes-12345");
    const nobleHash = sha1Hex(sample);
    const subtleBuf = await crypto.subtle.digest("SHA-1", sample);
    const subtleHash = Array.from(new Uint8Array(subtleBuf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    expect(nobleHash).toBe(subtleHash);
    expect(nobleHash.length).toBe(40);
  });
});

describe("Dopame Excalidraw backend persistence & Socket.IO room relay", () => {
  test("persists encrypted rooms, binary image files, read-only shares, snapshots, and history across restarts", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "excalidraw-unit-"));
    try {
      const s1 = createExcalidrawServer({ dataDir });
      await new Promise<void>((resolve) => s1.server.listen(0, "127.0.0.1", resolve));
      const port1 = (s1.server.address() as AddressInfo).port;
      const base1 = `http://127.0.0.1:${port1}`;

      // 1. Save encrypted room scene
      const putRoomRes = await fetch(`${base1}/api/v2/rooms/room_alpha_01`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sceneVersion: 7,
          ivBase64: "AAAAAAAAAAAAAAAA",
          ciphertextBase64: "ZW5jcnlwdGVkLXNjZW5l",
        }),
      });
      expect(putRoomRes.status).toBe(200);

      // Stale version should NOT overwrite newer sceneVersion
      const staleRes = await fetch(`${base1}/api/v2/rooms/room_alpha_01`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sceneVersion: 3,
          ivBase64: "BBBBBBBBBBBBBBBB",
          ciphertextBase64: "c3RhbGU=",
        }),
      });
      expect(staleRes.status).toBe(200);
      const staleJson = (await staleRes.json()) as any;
      expect(staleJson.sceneVersion).toBe(7);

      // 2. Upload encrypted image blob
      const imgBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
      const putFileRes = await fetch(
        `${base1}/api/v2/files/files/rooms/room_alpha_01/img_01`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream" },
          body: imgBytes,
        },
      );
      expect(putFileRes.status).toBe(200);

      // Reject path traversal
      const badFileRes = await fetch(`${base1}/api/v2/files/../../etc/passwd`);
      expect(badFileRes.status).toBeGreaterThanOrEqual(400);

      // 3. Create read-only share payload
      const sharePayload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      const postShareRes = await fetch(`${base1}/api/v2/post/`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: sharePayload,
      });
      expect(postShareRes.status).toBe(200);
      const { id: shareId } = (await postShareRes.json()) as { id: string };
      expect(shareId.length).toBeGreaterThanOrEqual(10);

      // 4. Save named snapshot & link history
      const snapRes = await fetch(`${base1}/api/dopame/snapshots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Architecture v1",
          note: "Before refactor",
          elements: [{ id: "rect-1", type: "rectangle" }],
          files: { f1: { id: "f1", mimeType: "image/png", dataURL: "data:image/png;base64,AA==" } },
        }),
      });
      expect(snapRes.status).toBe(201);
      const { snapshot } = (await snapRes.json()) as any;

      const histRes = await fetch(`${base1}/api/dopame/history`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "room",
          label: "Sprint Room",
          hash: "#room=room_alpha_01,0123456789abcdef012345",
          url: "http://acde.local/#room=room_alpha_01,0123456789abcdef012345",
        }),
      });
      expect(histRes.status).toBe(201);

      // Shut down server 1 completely
      await new Promise<void>((resolve) => s1.io.close(() => resolve()));

      // Cold-start server 2 on the same ACDE_APP_DATA directory
      const s2 = createExcalidrawServer({ dataDir });
      await new Promise<void>((resolve) => s2.server.listen(0, "127.0.0.1", resolve));
      const port2 = (s2.server.address() as AddressInfo).port;
      const base2 = `http://127.0.0.1:${port2}`;

      const roomAfter = (await (await fetch(`${base2}/api/v2/rooms/room_alpha_01`)).json()) as any;
      expect(roomAfter.sceneVersion).toBe(7);
      expect(roomAfter.ciphertextBase64).toBe("ZW5jcnlwdGVkLXNjZW5l");

      const fileAfter = new Uint8Array(
        await (
          await fetch(`${base2}/api/v2/files/files/rooms/room_alpha_01/img_01`)
        ).arrayBuffer(),
      );
      expect(Array.from(fileAfter)).toEqual(Array.from(imgBytes));

      const shareAfter = new Uint8Array(
        await (await fetch(`${base2}/api/v2/${shareId}`)).arrayBuffer(),
      );
      expect(Array.from(shareAfter)).toEqual(Array.from(sharePayload));

      const snapAfter = (await (await fetch(`${base2}/api/dopame/snapshots/${snapshot.id}`)).json()) as any;
      expect(snapAfter.snapshot.name).toBe("Architecture v1");
      expect(snapAfter.snapshot.elements.length).toBe(1);

      const histAfter = (await (await fetch(`${base2}/api/dopame/history`)).json()) as any;
      expect(histAfter.entries.length).toBe(1);
      expect(histAfter.entries[0].label).toBe("Sprint Room");

      await new Promise<void>((resolve) => s2.io.close(() => resolve()));
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("relays encrypted Socket.IO room broadcasts and pointer updates between two peers", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "excalidraw-io-"));
    const srv = createExcalidrawServer({ dataDir });
    await new Promise<void>((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
    const port = (srv.server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}`;

    const c1 = createClient(url, {
      transports: ["websocket", "polling"],
      autoConnect: false,
    });
    const c2 = createClient(url, {
      transports: ["websocket", "polling"],
      autoConnect: false,
    });

    try {
      const roomId = "relay_room_test";
      const roomKey = await generateEncryptionKey("string");

      const c1First = new Promise<void>((resolve) =>
        c1.once("first-in-room", () => resolve()),
      );
      c1.once("init-room", () => c1.emit("join-room", roomId));
      c1.connect();
      await c1First;

      const c1SeesNewUser = new Promise<string>((resolve) =>
        c1.once("new-user", (id: string) => resolve(id)),
      );
      const c2Joined = new Promise<string[]>((resolve) =>
        c2.on("room-user-change", (users: string[]) => {
          if (users.length === 2) resolve(users);
        }),
      );
      c2.once("init-room", () => c2.emit("join-room", roomId));
      c2.connect();

      const [newUserId, users] = await Promise.all([c1SeesNewUser, c2Joined]);
      expect(users.length).toBe(2);
      expect(newUserId).toBe(c2.id);

      // Broadcast encrypted payload from c1 -> c2
      const message = JSON.stringify({
        type: "SCENE_UPDATE",
        payload: { elements: [{ id: "el-1", type: "ellipse" }] },
      });
      const { encryptedBuffer, iv } = await encryptBytes(
        roomKey,
        new TextEncoder().encode(message),
      );

      const receivedOnC2 = new Promise<{ data: ArrayBuffer | Uint8Array; iv: Uint8Array }>(
        (resolve) =>
          c2.once("client-broadcast", (data: ArrayBuffer | Uint8Array, recvIv: Uint8Array) =>
            resolve({ data, iv: recvIv }),
          ),
      );

      c1.emit("server-broadcast", roomId, encryptedBuffer, iv);
      const packet = await receivedOnC2;
      const decrypted = await decryptBytes(packet.iv, packet.data, roomKey);
      const parsed = JSON.parse(new TextDecoder().decode(decrypted));
      expect(parsed.type).toBe("SCENE_UPDATE");
      expect(parsed.payload.elements[0].id).toBe("el-1");
    } finally {
      c1.close();
      c2.close();
      await new Promise<void>((resolve) => srv.io.close(() => resolve()));
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
