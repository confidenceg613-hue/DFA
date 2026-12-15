import type { Request, Response, NextFunction } from "express";

// Gates admin-only routes (subscription code management) behind a shared
// secret sent as `x-admin-secret`. Never logs or echoes the secret back.
export function requireAdmin(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  // Default Admin HQ code is 2007. ADMIN_SECRET can override it.
  const secret = process.env.ADMIN_SECRET || "2007";

  const provided = req.header("x-admin-secret");
  if (!provided || provided !== secret) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  next();
}
