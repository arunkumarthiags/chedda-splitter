import compression from "compression";
import express, { type Express } from "express";
import fs from "fs";
import path from "path";

export function serveStatic(app: Express) {
  const distPath = path.resolve(__dirname, "public");
  if (!fs.existsSync(distPath)) {
    throw new Error(
      `Could not find the build directory: ${distPath}, make sure to build the client first`,
    );
  }

  // Only Vite's content-fingerprinted build assets get the long-lived cache.
  app.use("/assets", compression(), express.static(path.join(distPath, "assets"), {
    setHeaders(res, file) {
      if (/-[\w-]{8}\.[a-z0-9]+$/i.test(path.basename(file))) {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      }
    },
  }), (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.sendStatus(404);
  });

  app.use(express.static(distPath));

  // fall through to index.html if the file doesn't exist
  app.use("/{*path}", (_req, res) => {
    res.sendFile(path.resolve(distPath, "index.html"));
  });
}
