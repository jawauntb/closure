// src/index.ts
//
// Entry point: builds the app and listens. Kept separate from app.ts so
// tests can import createApp() without binding a port.

import { createApp } from "./app.js";

const port = Number(process.env.PORT) || 8080;
const app = createApp();

app.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`closure server listening on :${port}`);
});
