import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 30143,
    strictPort: true,
    proxy: { "/api": { target: "http://127.0.0.1:30142", ws: true } },
  },
  preview: { host: "127.0.0.1", port: 30142, strictPort: true },
});
