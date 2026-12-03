import { createExcalidrawServer } from "./app";

const port = Number(process.env.PORT || 3000);
const { server } = createExcalidrawServer();

server.listen(port, () => {
  console.log(`[excalidraw-dopame] listening on port ${port}`);
});
