import express from "express";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Server as SocketIO } from "socket.io";

import { LocalExcalidrawStorage } from "./storage";

type UserToFollow = {
  socketId: string;
  username: string;
};

type OnUserFollowedPayload = {
  userToFollow: UserToFollow;
  action: "FOLLOW" | "UNFOLLOW";
};

export interface CreateServerOptions {
  dataDir?: string;
  publicDir?: string;
}

export function createExcalidrawServer(options: CreateServerOptions = {}) {
  const dataDir =
    options.dataDir ||
    process.env.ACDE_APP_DATA ||
    path.resolve(process.cwd(), ".local-data");
  const publicDir =
    options.publicDir ||
    path.resolve(import.meta.dir, "../.dopame-build/public");

  const storage = new LocalExcalidrawStorage(dataDir);
  const app = express();
  app.disable("x-powered-by");

  const MAX_RAW_BYTES = 25 * 1024 * 1024;
  const rawBodyMiddleware: express.RequestHandler = (req, res, next) => {
    if (Buffer.isBuffer(req.body)) {
      next();
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;
    req.on("data", (chunk: Buffer | string) => {
      if (aborted) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_RAW_BYTES) {
        aborted = true;
        res.status(413).json({ error_class: "RequestTooLargeError" });
        req.resume();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (aborted) return;
      req.body = Buffer.concat(chunks);
      next();
    });
    req.on("error", (err) => {
      if (aborted) return;
      aborted = true;
      next(err);
    });
  };
  const jsonBodyMiddleware = express.json({
    limit: "25mb",
  });

  // Health & diagnostics
  app.get("/api/health", (_req, res) => {
    res.json({
      ok: true,
      app: "excalidraw",
      ...storage.stats(),
    });
  });

  // ---------------------------------------------------------------------------
  // Local encrypted room scene persistence (replaces Firebase Firestore)
  // ---------------------------------------------------------------------------
  app.get("/api/v2/rooms/:roomId", (req, res) => {
    try {
      const record = storage.getRoom(req.params.roomId);
      if (!record) {
        res.status(404).json({ error: "Room not found" });
        return;
      }
      res.json(record);
    } catch (error: any) {
      res.status(400).json({ error: error?.message || "Invalid roomId" });
    }
  });

  app.put("/api/v2/rooms/:roomId", jsonBodyMiddleware, (req, res) => {
    try {
      const { sceneVersion, ivBase64, ciphertextBase64 } = req.body || {};
      if (
        typeof sceneVersion !== "number" ||
        typeof ivBase64 !== "string" ||
        typeof ciphertextBase64 !== "string"
      ) {
        res.status(400).json({ error: "Invalid room payload" });
        return;
      }
      const saved = storage.saveRoom(req.params.roomId, {
        sceneVersion,
        ivBase64,
        ciphertextBase64,
      });
      res.json(saved);
    } catch (error: any) {
      res.status(400).json({ error: error?.message || "Failed to save room" });
    }
  });

  // Also accept POST for navigator.sendBeacon / keepalive unload flushes
  app.post("/api/v2/rooms/:roomId", jsonBodyMiddleware, (req, res) => {
    try {
      const { sceneVersion, ivBase64, ciphertextBase64 } = req.body || {};
      if (
        typeof sceneVersion !== "number" ||
        typeof ivBase64 !== "string" ||
        typeof ciphertextBase64 !== "string"
      ) {
        res.status(400).json({ error: "Invalid room payload" });
        return;
      }
      const saved = storage.saveRoom(req.params.roomId, {
        sceneVersion,
        ivBase64,
        ciphertextBase64,
      });
      res.json(saved);
    } catch (error: any) {
      res.status(400).json({ error: error?.message || "Failed to save room" });
    }
  });

  // ---------------------------------------------------------------------------
  // Local encrypted binary file persistence (replaces Firebase Storage)
  // ---------------------------------------------------------------------------
  app.put("/api/v2/files/*", rawBodyMiddleware, (req, res) => {
    try {
      const relPath = (req.params as Record<string, string>)[0] || "";
      const body = req.body;
      if (!Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
        res.status(400).json({ error: "Expected binary payload" });
        return;
      }
      storage.saveFile(relPath, body);
      res.status(200).json({ ok: true });
    } catch (error: any) {
      res.status(400).json({ error: error?.message || "Failed to store file" });
    }
  });

  app.get("/api/v2/files/*", (req, res) => {
    try {
      const relPath = (req.params as Record<string, string>)[0] || "";
      const data = storage.getFile(relPath);
      if (!data) {
        res.status(404).json({ error: "File not found" });
        return;
      }
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      res.status(200).send(data);
    } catch (error: any) {
      res.status(400).json({ error: error?.message || "Invalid file path" });
    }
  });

  // ---------------------------------------------------------------------------
  // Read-only share links (replaces json.excalidraw.com/api/v2/)
  // ---------------------------------------------------------------------------
  app.post("/api/v2/post", rawBodyMiddleware, (req, res) => {
    try {
      const body = req.body;
      if (!Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
        res.status(400).json({ error: "Expected binary payload" });
        return;
      }
      const id = storage.createShare(body);
      res.status(200).json({ id });
    } catch (error: any) {
      res.status(500).json({ error: error?.message || "Failed to save share" });
    }
  });

  app.post("/api/v2/post/", rawBodyMiddleware, (req, res) => {
    try {
      const body = req.body;
      if (!Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
        res.status(400).json({ error: "Expected binary payload" });
        return;
      }
      const id = storage.createShare(body);
      res.status(200).json({ id });
    } catch (error: any) {
      res.status(500).json({ error: error?.message || "Failed to save share" });
    }
  });

  app.get("/api/v2/:id", (req, res) => {
    try {
      const data = storage.getShare(req.params.id);
      if (!data) {
        res.status(404).json({ error: "Share not found" });
        return;
      }
      res.setHeader("Content-Type", "application/octet-stream");
      res.status(200).send(data);
    } catch (error: any) {
      res.status(400).json({ error: error?.message || "Invalid share id" });
    }
  });

  // ---------------------------------------------------------------------------
  // Dopame Studio extensions: local named board snapshots & recent links hub
  // ---------------------------------------------------------------------------
  app.get("/api/dopame/snapshots", (_req, res) => {
    res.json({ snapshots: storage.listSnapshots() });
  });

  app.post("/api/dopame/snapshots", jsonBodyMiddleware, (req, res) => {
    try {
      const { id, name, note, elements, appState, files } = req.body || {};
      if (!name || typeof name !== "string") {
        res.status(400).json({ error: "Snapshot name is required" });
        return;
      }
      const summary = storage.saveSnapshot({
        id,
        name,
        note,
        elements: Array.isArray(elements) ? elements : [],
        appState,
        files,
      });
      res.status(201).json({ snapshot: summary });
    } catch (error: any) {
      res
        .status(400)
        .json({ error: error?.message || "Failed to save snapshot" });
    }
  });

  app.get("/api/dopame/snapshots/:id", (req, res) => {
    try {
      const snapshot = storage.getSnapshot(req.params.id);
      if (!snapshot) {
        res.status(404).json({ error: "Snapshot not found" });
        return;
      }
      res.json({ snapshot });
    } catch (error: any) {
      res.status(400).json({ error: error?.message || "Invalid snapshot id" });
    }
  });

  app.delete("/api/dopame/snapshots/:id", (req, res) => {
    try {
      const deleted = storage.deleteSnapshot(req.params.id);
      if (!deleted) {
        res.status(404).json({ error: "Snapshot not found" });
        return;
      }
      res.json({ ok: true });
    } catch (error: any) {
      res.status(400).json({ error: error?.message || "Invalid snapshot id" });
    }
  });

  app.get("/api/dopame/history", (_req, res) => {
    res.json({ entries: storage.listHistory() });
  });

  app.post("/api/dopame/history", jsonBodyMiddleware, (req, res) => {
    try {
      const { kind, label, hash, url, elementCount } = req.body || {};
      if (
        (kind !== "room" && kind !== "share") ||
        typeof hash !== "string" ||
        !hash.trim()
      ) {
        res.status(400).json({ error: "Invalid history entry" });
        return;
      }
      const item = storage.recordHistory({
        kind,
        label,
        hash: hash.trim(),
        url: typeof url === "string" && url.trim() ? url.trim() : hash.trim(),
        elementCount: typeof elementCount === "number" ? elementCount : undefined,
      });
      res.status(201).json({ entry: item });
    } catch (error: any) {
      res
        .status(400)
        .json({ error: error?.message || "Failed to record history" });
    }
  });

  app.delete("/api/dopame/history/:id", (req, res) => {
    const deleted = storage.deleteHistory(req.params.id);
    if (!deleted) {
      res.status(404).json({ error: "History item not found" });
      return;
    }
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // Built Excalidraw SPA static files
  // ---------------------------------------------------------------------------
  if (fs.existsSync(publicDir)) {
    app.use(
      express.static(publicDir, {
        index: "index.html",
        maxAge: "1h",
      }),
    );

    app.get("*", (req, res, next) => {
      if (req.path.startsWith("/api/") || req.path.startsWith("/socket.io")) {
        next();
        return;
      }
      const indexHtml = path.join(publicDir, "index.html");
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
        return;
      }
      next();
    });
  }

  const server = http.createServer(app);

  // ---------------------------------------------------------------------------
  // Embedded excalidraw-room Socket.IO collaboration relay
  // ---------------------------------------------------------------------------
  const io = new SocketIO(server, {
    transports: ["websocket", "polling"],
    maxHttpBufferSize: 25 * 1024 * 1024,
    cors: {
      allowedHeaders: ["Content-Type", "Authorization"],
      origin: "*",
      credentials: true,
    },
    allowEIO3: true,
  });

  io.on("connection", (socket) => {
    io.to(socket.id).emit("init-room");

    socket.on("join-room", async (roomID: string) => {
      await socket.join(roomID);
      const sockets = await io.in(roomID).fetchSockets();
      if (sockets.length <= 1) {
        io.to(socket.id).emit("first-in-room");
      } else {
        socket.broadcast.to(roomID).emit("new-user", socket.id);
      }

      io.in(roomID).emit(
        "room-user-change",
        sockets.map((s) => s.id),
      );
    });

    socket.on(
      "server-broadcast",
      (roomID: string, encryptedData: ArrayBuffer | Buffer, iv: Uint8Array) => {
        socket.broadcast.to(roomID).emit("client-broadcast", encryptedData, iv);
      },
    );

    socket.on(
      "server-volatile-broadcast",
      (roomID: string, encryptedData: ArrayBuffer | Buffer, iv: Uint8Array) => {
        socket.volatile.broadcast
          .to(roomID)
          .emit("client-broadcast", encryptedData, iv);
      },
    );

    socket.on("user-follow", async (payload: OnUserFollowedPayload) => {
      if (!payload?.userToFollow?.socketId) {
        return;
      }
      const roomID = `follow@${payload.userToFollow.socketId}`;
      if (payload.action === "FOLLOW") {
        await socket.join(roomID);
      } else if (payload.action === "UNFOLLOW") {
        await socket.leave(roomID);
      }
      const sockets = await io.in(roomID).fetchSockets();
      const followedBy = sockets.map((s) => s.id);
      io.to(payload.userToFollow.socketId).emit(
        "user-follow-room-change",
        followedBy,
      );
    });

    socket.on("disconnecting", async () => {
      for (const roomID of Array.from(socket.rooms)) {
        const otherClients = (await io.in(roomID).fetchSockets()).filter(
          (s) => s.id !== socket.id,
        );
        const isFollowRoom = roomID.startsWith("follow@");

        if (!isFollowRoom && otherClients.length > 0) {
          socket.broadcast.to(roomID).emit(
            "room-user-change",
            otherClients.map((s) => s.id),
          );
        }

        if (isFollowRoom && otherClients.length === 0) {
          const targetSocketId = roomID.replace("follow@", "");
          io.to(targetSocketId).emit("broadcast-unfollow");
        }
      }
    });

    socket.on("disconnect", () => {
      socket.removeAllListeners();
      socket.disconnect();
    });
  });

  return { app, server, io, storage };
}
