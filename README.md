# Excalidraw for Dopame OS (WIP — Migration Scaffold)

- **Upstream**: [excalidraw/excalidraw](https://github.com/excalidraw/excalidraw) & [excalidraw/excalidraw-room](https://github.com/excalidraw/excalidraw-room)
- **License**: MIT
- **Status**: Initialized repository scaffold to lock Star Hunter claim slot. Migration work in progress.

## Planned Migration Scope
1. Replace `crypto.subtle` AES-GCM encryption with pure JS `@noble/ciphers` while preserving Excalidraw JWK key format.
2. Bundle `excalidraw-room` socket.io relay and local persistent room/image/share storage inside the Dopame backend (data stored in app data directory).
3. Replace `window.confirm` stop-collaboration dialog with an in-page accessible dialog and add full semantic tree + `acde:actions` (`>=3` core actions).
4. Add 4 practical enhancements and automated two-pass `*.e2e.ts` persistence/stability tests.
