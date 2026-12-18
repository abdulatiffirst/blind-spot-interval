import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwind from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "VITE_");
  const backend = process.env.VITE_BACKEND ?? env.VITE_BACKEND;
  const legacy = backend === "legacy";
  const supabase = backend === "supabase";
  const apiTarget = legacy || supabase ? "http://127.0.0.1:3001" : null;
  const functionsProxy = {
    target: "http://127.0.0.1:5001",
    rewrite: (path: string) =>
      "/demo-blind-spot-interval/europe-west1/api" + path,
  };
  return {
    envDir: fileURLToPath(new URL("../..", import.meta.url)),
    root: fileURLToPath(new URL(".", import.meta.url)),
    plugins: [
      react(),
      tailwind(),
      {
        name: "desktop-auth-preload",
        apply: "build",
        transformIndexHtml: {
          order: "post",
          handler(_html, { bundle }) {
            if (legacy || supabase || !bundle) return;
            const auth = Object.values(bundle).find(
              (entry) =>
                entry.type === "chunk" &&
                entry.moduleIds.some((id) => id.endsWith("/src/firebase.ts")),
            );
            if (!auth) return;
            return [
              {
                tag: "link",
                injectTo: "head",
                attrs: {
                  rel: "preload",
                  as: "script",
                  crossorigin: "anonymous",
                  media: "(min-width: 900px) and (pointer: fine)",
                  fetchpriority: "low",
                  href: `/${auth.fileName}`,
                },
              },
            ];
          },
        },
      },
      {
        name: "build-info",
        apply: "build",
        generateBundle() {
          let commit = process.env.GITHUB_SHA ?? null;
          if (!commit) {
            try {
              commit = execFileSync("git", ["rev-parse", "HEAD"], {
                encoding: "utf8",
                stdio: ["ignore", "pipe", "ignore"],
              }).trim();
            } catch {
              commit = null;
            }
          }
          const { version } = JSON.parse(
            readFileSync(
              new URL("../../package.json", import.meta.url),
              "utf8",
            ),
          );
          this.emitFile({
            type: "asset",
            fileName: "build-info.json",
            source: JSON.stringify({ version, commit }) + "\n",
          });
        },
      },
    ],
    server: {
      proxy: {
        "/api": apiTarget ?? functionsProxy,
        ...(supabase
          ? {
              "^/((authorize|token|revoke|register)([/?]|$)|\\.well-known/oauth-)":
                "http://127.0.0.1:3001",
            }
          : !legacy
            ? {
                "^/((authorize|token|revoke|register)([/?]|$)|\\.well-known/oauth-)":
                  functionsProxy,
              }
            : {}),
      },
    },
    build: { outDir: "dist", emptyOutDir: true, manifest: true },
  };
});
