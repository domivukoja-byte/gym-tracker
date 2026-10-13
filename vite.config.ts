import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  publicDir: "static",
  build: { outDir: "dist" },
  server: {
    // The real API runs in the local stack: `npm run dev:netlify` serves it on
    // 8899, so `npm run dev` gets hot reload with a working backend. `xfwd`
    // forwards the browser-facing host, which the API's same-origin check needs.
    proxy: { "/api": { target: "http://localhost:8899", xfwd: true } },
  },
});
