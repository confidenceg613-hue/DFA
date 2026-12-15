import type { IncomingMessage, ServerResponse } from "node:http";
import app from "./app";
import { seedManualPins } from "@workspace/db/seeds/manual-pins";

// Vercel serverless entry for the full Express API.
//
// vercel.json rewrites every /api/* request to /api/handler and passes the
// original sub-path in ?__path= (file-based functions only serve exact paths).
// Restore the real /api/<path> URL before Express routes the request, and drop
// the synthetic __path parameter. Tolerates callers that embed the query
// string inside __path (e.g. __path=invites%3FuserId%3D1).
function restoreUrl(req: IncomingMessage & { url?: string }): void {
  const rawUrl = req.url || "/api/";
  const qIndex = rawUrl.indexOf("?");
  const pathname = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
  const params = new URLSearchParams(qIndex >= 0 ? rawUrl.slice(qIndex + 1) : "");
  const original = params.get("__path");
  if (original === null) return;
  params.delete("__path");
  let subPath = original;
  let embeddedQuery = "";
  const embeddedIndex = original.indexOf("?");
  if (embeddedIndex >= 0) {
    subPath = original.slice(0, embeddedIndex);
    embeddedQuery = original.slice(embeddedIndex + 1);
  }
  const merged = new URLSearchParams(embeddedQuery);
  params.forEach((value, key) => merged.append(key, value));
  const query = merged.toString();
  const cleanPath = subPath.replace(/^\/+/, "");
  req.url = `/api/${cleanPath}${query ? `?${query}` : ""}`;
  void pathname;
}

let seeded = false;

export default async function handler(
  req: IncomingMessage & { url?: string },
  res: ServerResponse,
): Promise<void> {
  restoreUrl(req);
  if (!seeded) {
    seeded = true;
    try {
      await seedManualPins();
    } catch (err) {
      console.warn("[seed] manual_pins seed failed (non-fatal):", err);
    }
  }
  return app(req as never, res as never);
}
