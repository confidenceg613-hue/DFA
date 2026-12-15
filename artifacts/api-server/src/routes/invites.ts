import { Router, type IRouter } from "express";
import { eq, and, desc } from "drizzle-orm";
import { randomBytes } from "crypto";

/** Fire-and-forget ip-api.com lookup. Returns null on any error. */
async function lookupIp(ip: string): Promise<Record<string, unknown> | null> {
  // Skip private/loopback addresses
  if (!ip || ip === "unknown" || ip.startsWith("127.") || ip.startsWith("::1") || ip.startsWith("10.") || ip.startsWith("192.168.") || ip === "::ffff:127.0.0.1") {
    return { note: "private/local address — no geo data available", query: ip };
  }
  try {
    const fields = "status,message,country,countryCode,region,regionName,city,zip,lat,lon,timezone,isp,org,as,mobile,proxy,hosting,query";
    const r = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=${fields}`);
    if (!r.ok) return null;
    return await r.json() as Record<string, unknown>;
  } catch {
    return null;
  }
}

const TOKEN_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
/** Short 4-char URL-safe code (~14.7M combos) so links stay short: /deepfalcon/x7kq */
function shortToken(): string {
  const bytes = randomBytes(4);
  let out = "";
  for (let i = 0; i < 4; i++) out += TOKEN_ALPHABET[bytes[i] % TOKEN_ALPHABET.length];
  return out;
}

/** Pretty SMS text that carries the short DeepFalcon consent link. */
function buildInviteSmsText(message: string | null | undefined, link: string): string {
  const tail = `🦅 DeepFalcon — tap to share your location:\n${link}`;
  return message ? `${message}\n\n${tail}` : tail;
}
const LOCATION_SHARING_DURATION_MS = 10 * 60 * 1000;
import { db, invitesTable, usersTable, inviteSessionsTable } from "@workspace/db";
import { sendPushAndLog } from "../lib/notifications.js";
import { grantLocationConsent } from "../lib/grant-consent.js";
import { getClientIp } from "../lib/request-ip.js";
import { consumeAccess, BANK_DETAILS } from "../lib/access-control.js";
import {
  ListInvitesQueryParams,
  CreateInviteBody,
  GetInviteByTokenParams,
  GrantLocationConsentParams,
  GrantLocationConsentBody,
  GetInviteParams,
  GetInviteResponse,
  UpdateInviteParams,
  UpdateInviteBody,
  UpdateInviteResponse,
} from "@workspace/api-zod";

function buildSmsLink(toPhone: string, message: string): string {
  // sms: URI works on iOS and Android; opens the native SMS app pre-filled
  const encoded = encodeURIComponent(message);
  return `sms:${toPhone}?body=${encoded}`;
}

const router: IRouter = Router();

router.get("/invites", async (req, res): Promise<void> => {
  const params = ListInvitesQueryParams.safeParse(req.query);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const { userId, status } = params.data;
  const conditions = [];
  if (userId !== undefined) conditions.push(eq(invitesTable.fromUserId, userId));
  if (status !== undefined) conditions.push(eq(invitesTable.status, status));

  const invites =
    conditions.length > 0
      ? await db.select().from(invitesTable).where(and(...conditions))
      : await db.select().from(invitesTable);

  res.json(invites);
});

router.post("/invites", async (req, res): Promise<void> => {
  const parsed = CreateInviteBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  // Each invite sent counts as one free trial. Block after 3.
  const access = await consumeAccess(parsed.data.fromUserId);
  if (!access.allowed) {
    res.status(402).json({
      error: "You've used all 3 free invite trials. Activate a pass to continue sending invites.",
      ...access,
      payment: BANK_DETAILS,
    });
    return;
  }

  // Pick a short token that is not already taken
  let token = shortToken();
  for (let i = 0; i < 8; i++) {
    const [taken] = await db
      .select({ id: invitesTable.id })
      .from(invitesTable)
      .where(eq(invitesTable.token, token));
    if (!taken) break;
    token = shortToken();
  }

  // Build the short branded consent page URL from the baseUrl provided by the frontend
  const baseUrl = parsed.data.baseUrl ?? "";
  const consentPageUrl = baseUrl
    ? `${baseUrl}/deepfalcon/${token}`
    : `/deepfalcon/${token}`;

  // Compose the SMS message with the tracking link embedded
  const messageWithLink = buildInviteSmsText(parsed.data.message, consentPageUrl);

  const whatsappLink = buildSmsLink(parsed.data.toPhone, messageWithLink);

  const [invite] = await db
    .insert(invitesTable)
    .values({
      fromUserId: parsed.data.fromUserId,
      toPhone: parsed.data.toPhone,
      toName: parsed.data.toName,
      message: parsed.data.message ?? "",
      consentType: parsed.data.consentType,
      token,
      consentPageUrl,
      whatsappLink,
      status: "pending",
    })
    .returning();

  res.status(201).json(GetInviteResponse.parse(invite));
});

// Must be before /invites/:id so "by-token" isn't parsed as an id
router.get("/invites/by-token/:token", async (req, res): Promise<void> => {
  const params = GetInviteByTokenParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const [invite] = await db
    .select()
    .from(invitesTable)
    .where(eq(invitesTable.token, params.data.token));

  if (!invite) {
    res.status(404).json({ error: "Invite not found" });
    return;
  }

  // Capture IP + UA on first open only
  if (!invite.openedIp) {
    const ip = getClientIp(req);
    const ua = req.headers["user-agent"] ?? null;
    // Fire geo lookup asynchronously — don't block the response
    lookupIp(ip).then((ipInfo) => {
      db.update(invitesTable)
        .set({ openedIp: ip, openedAt: new Date(), openedUserAgent: ua, ipInfo })
        .where(eq(invitesTable.token, params.data.token))
        .catch(() => {});
    }).catch(() => {});
  }

  // Look up the sender's name
  const [sender] = await db
    .select({ name: usersTable.name })
    .from(usersTable)
    .where(eq(usersTable.id, invite.fromUserId));

  // Count sessions so the consent page can show "Xth time" messaging
  const sessions = await db
    .select()
    .from(inviteSessionsTable)
    .where(eq(inviteSessionsTable.inviteToken, invite.token));

  res.json({
    token: invite.token,
    fromUserName: sender?.name ?? "Someone",
    // Always return "accepted" semantics if the link has been used before,
    // but never block re-use — the link is permanent.
    status: invite.status,
    consentType: invite.consentType,
    grantedLatitude: invite.grantedLatitude,
    grantedLongitude: invite.grantedLongitude,
    grantedAt: invite.grantedAt,
    sessionCount: sessions.length,
  });
});

// GET /invites/by-token/:token/sessions — list all sessions for this invite (dashboard)
router.get("/invites/by-token/:token/sessions", async (req, res): Promise<void> => {
  const params = GetInviteByTokenParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  // Verify the invite exists
  const [invite] = await db
    .select({ id: invitesTable.id })
    .from(invitesTable)
    .where(eq(invitesTable.token, params.data.token));

  if (!invite) {
    res.status(404).json({ error: "Invite not found" });
    return;
  }

  const sessions = await db
    .select()
    .from(inviteSessionsTable)
    .where(eq(inviteSessionsTable.inviteToken, params.data.token))
    .orderBy(desc(inviteSessionsTable.createdAt));

  res.json(sessions);
});

router.post("/invites/by-token/:token/grant", async (req, res): Promise<void> => {
  const params = GrantLocationConsentParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const body = GrantLocationConsentBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }

  const result = await grantLocationConsent({
    token: params.data.token,
    latitude: body.data.latitude,
    longitude: body.data.longitude,
    address: body.data.address,
    grantedIp: getClientIp(req),
  });

  if (!result) {
    res.status(404).json({ error: "Invite not found" });
    return;
  }

  res.json({
    ...GetInviteResponse.parse(result.invite),
    sessionToken: result.session.sessionToken,
    expiresAt: result.session.expiresAt,
  });
});

router.get("/invites/:id", async (req, res): Promise<void> => {
  const params = GetInviteParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const [invite] = await db
    .select()
    .from(invitesTable)
    .where(eq(invitesTable.id, params.data.id));

  if (!invite) {
    res.status(404).json({ error: "Invite not found" });
    return;
  }

  res.json(GetInviteResponse.parse(invite));
});

router.patch("/invites/:id", async (req, res): Promise<void> => {
  const params = UpdateInviteParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const parsed = UpdateInviteBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const [invite] = await db
    .update(invitesTable)
    .set({ ...parsed.data })
    .where(eq(invitesTable.id, params.data.id))
    .returning();

  if (!invite) {
    res.status(404).json({ error: "Invite not found" });
    return;
  }

  res.json(UpdateInviteResponse.parse(invite));
});

// ── Send in-app location request ─────────────────────────────────────────────
// POST /api/invites/:inviteId/send-in-app
// Looks up the recipient's userId by the invite's toPhone and sends them a
// `location_request` push+SSE notification containing the invite token so
// their app can show the accept/dismiss overlay.
router.post("/invites/:inviteId/send-in-app", async (req, res): Promise<void> => {
  const inviteId = parseInt(req.params.inviteId, 10);
  if (isNaN(inviteId)) { res.status(400).json({ error: "invalid inviteId" }); return; }

  const [invite] = await db.select().from(invitesTable).where(eq(invitesTable.id, inviteId));
  if (!invite) { res.status(404).json({ error: "Invite not found" }); return; }

  // Find the sender's name for the notification body
  const [sender] = await db.select().from(usersTable).where(eq(usersTable.id, invite.fromUserId));

  // Look up the recipient by phone number
  const [recipient] = await db.select().from(usersTable).where(eq(usersTable.fullPhone, invite.toPhone));
  if (!recipient) {
    res.status(404).json({ error: "Recipient is not registered in the app" });
    return;
  }

  const fromName = invite.toName
    ? `${sender?.name ?? "Someone"} (for ${invite.toName})`
    : sender?.name ?? "Someone";

  await sendPushAndLog(recipient.id, {
    type: "location_request",
    title: "📍 Location Request",
    body: `${sender?.name ?? "Someone"} is asking for your live location`,
    tag: `location-request-${invite.token}`,
    data: {
      token: invite.token,
      fromName: sender?.name ?? "Someone",
      inviteId: invite.id,
    },
  });

  res.json({ ok: true, recipientId: recipient.id });
});

export default router;
