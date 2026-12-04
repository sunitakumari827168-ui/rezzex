import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { Request, Response } from "express";
import { createApiApp } from "./server-api.ts";

export { createApiApp };

const PORT = Number(process.env.PORT) || 3000;

async function startServer() {
  const app = createApiApp();

  const serverDir = path.dirname(fileURLToPath(import.meta.url));
  const candidateDistDirs = [
    path.resolve(serverDir, "dist"),
    path.resolve(process.cwd(), "dist"),
  ];
  const distDir =
    candidateDistDirs.find((dir) => fs.existsSync(path.join(dir, "index.html"))) ?? candidateDistDirs[0];
  const distIndexPath = path.join(distDir, "index.html");

  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(
      express.static(distDir, {
        index: false,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith(".html")) {
            res.setHeader("Cache-Control", "no-store, max-age=0");
          }
        },
      }),
    );
    app.get("*", (req: Request, res: Response) => {
      if (req.path.startsWith("/assets/")) {
        res.status(404).send("Asset not found");
        return;
      }
      if (!fs.existsSync(distIndexPath)) {
        res.status(404).send("Application build not found. Run npm run build.");
        return;
      }
      res.setHeader("Cache-Control", "no-store, max-age=0");
      res.sendFile(distIndexPath);
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`REZZEXLICENCEDASHBOARD listening on http://0.0.0.0:${PORT}`);
  });
}

function isDirectEntrypoint(): boolean {
  try {
    const rawArg = process.argv[1];
    if (!rawArg) return false;
    const entryFile = fs.realpathSync(path.resolve(rawArg));
    const currentFile = fs.realpathSync(fileURLToPath(import.meta.url));
    return entryFile === currentFile;
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  startServer().catch((err) => {
    console.error("Failed to start server:", err);
    process.exit(1);
  });
}
