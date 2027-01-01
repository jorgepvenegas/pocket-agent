import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import solid from "vite-plugin-solid";
import { defineConfig } from "vitest/config";

const backendTarget = process.env.SBX_WEB_DEV_BACKEND || "http://127.0.0.1:4321";

export default defineConfig(({ mode }) => ({
  root: resolve(import.meta.dirname, "ui"),
  publicDir: resolve(import.meta.dirname, "public"),
  plugins: [tailwindcss(), solid()],
  resolve: {
    alias: {
      "~": resolve(import.meta.dirname, "ui/src"),
      "@shared": resolve(import.meta.dirname, "src"),
    },
    ...(mode === "test" ? { conditions: ["development", "browser"] } : {}),
  },
  build: {
    outDir: resolve(import.meta.dirname, "dist"),
    emptyOutDir: true,
    target: "es2022",
  },
  server: {
    port: 5173,
    strictPort: false,
    proxy: {
      "/api": {
        target: backendTarget,
        changeOrigin: true,
      },
      "/preview": {
        target: backendTarget,
        changeOrigin: true,
        ws: true,
      },
    },
  },
  test: {
    environment: "jsdom",
    include: ["test/**/*.{test,spec}.{ts,tsx}"],
    globals: false,
    deps: {
      optimizer: {
        client: {
          include: ["solid-js", "@kobalte/core"],
        },
      },
    },
  },
}));
