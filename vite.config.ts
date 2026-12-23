import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  build: {
    target: "es2022",
    // The main window and the small always-on-top one.
    rollupOptions: { input: { main: "index.html", mini: "mini.html" } },
  },
});
