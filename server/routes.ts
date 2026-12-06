import { streamCsv, streamJson } from "./streamLedger";
import type { Express, Request, Response, NextFunction } from "express";
import type { Server } from "http";
import { registerLimits, completeSignupLimits, loginLimits, forgotPasswordLimits, resetPasswordLimits, changePasswordLimits } from "./authLimits";
import { expenseSplits, LedgerError, memberId, positiveAmount } from "@shared/ledger";
import { ledgerReads, MembershipError, storage } from "./storage";
import { finishRecovery, sendRecoveryEmail } from "./passwordRecovery";
import { supabase, authRequest } from "./supabase";
import { clearBrowserSession, sessionToken, setBrowserSession, wantsBrowserSession } from "./browserSession";
import { issueAppToken, readAppToken } from "./appToken";
import { checkNewPassword, PasswordPolicyError } from "./passwordPolicy";
import { finishSignup, sendSignupEmail, SignupError } from "./signup";
import { insertGroupSchema, type User } from "@shared/schema";

declare global {
  namespace Express {
    interface Request {
      user?: User;
    }
  }
}

function toSafeUser(user: User) {
  return { id: user.id, username: user.username, email: user.email, displayName: user.displayName, avatarColor: user.avatarColor };
}

async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = sessionToken(req);
  if (!token) return res.status(401).json({ message: "Not authenticated" });
  const session = readAppToken(token);
  if (!session) return res.status(401).json({ message: "Not authenticated" });
  const { data, error } = await supabase.auth.getUser(session.providerToken);
  if (error || !data.user) {
    return res.status(401).json({ message: "Not authenticated" });
  }
  const dbUser = await storage.getUserByAuthId(data.user.id);
  if (!dbUser || (dbUser.requireAppSession && !session.appIssued)) {
    return res.status(401).json({ message: "Not authenticated" });
  }
  req.user = dbUser;
  next();
}

function expenseMetadata(input: any) {
  const { description, category = "general", notes } = input;
  if (typeof description !== "string" || !description.trim()) throw new LedgerError("Enter a description");
  if (typeof category !== "string" || (notes != null && typeof notes !== "string")) throw new LedgerError("Invalid category or notes");
  return { description, category, notes };
}

function expenseAllocation(input: any) {
  const amount = positiveAmount(input.amount);
  const paidById = memberId(input.paidById);
  const splitType = input.splitType ?? "equal";
  return { amount, paidById, splitType, splits: expenseSplits(amount, splitType, input.splits) };
}

function normalizeEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : undefined;
}

const USERNAME_REGEX = /^[a-zA-Z0-9_]+$/;

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  app.use("/api", (_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    next();
  });
  // === AUTH ROUTES ===
  app.post("/api/auth/register", ...registerLimits, async (req: Request, res: Response) => {
    try {
      const email = normalizeEmail(req.body?.email);
      if (!email) return res.status(400).json({ message: "Enter a valid email address." });
      if (!process.env.APP_URL) return res.status(503).json({ message: "Confirmation email is unavailable." });
      await sendSignupEmail(email, process.env.APP_URL);
      if (req.body.password !== undefined) {
        return res.status(409).json({ message: "Check your email to finish signing up, then refresh CheddaSplit to sign in." });
      }
      return res.status(202).json({ message: "Check your inbox for a signup link. Existing users can sign in or reset their password." });
    } catch (error) {
      if (error instanceof SignupError) return res.status(error.status).json({ message: error.message });
      console.error("Signup email request failed");
      return res.status(503).json({ message: "Confirmation email is temporarily unavailable. Please try again." });
    }
  });

  app.post("/api/auth/complete-signup", ...completeSignupLimits, async (req: Request, res: Response) => {
    try {
      const email = normalizeEmail(req.body?.email);
      const { code, password } = req.body ?? {};
      const username = typeof req.body?.username === "string" ? req.body.username.trim().toLowerCase() : "";
      const displayName = typeof req.body?.displayName === "string" ? req.body.displayName.trim() : "";
      if (!email || typeof code !== "string" || !code || code.length > 256) {
        return res.status(400).json({ message: "Open your signup link and enter the email address it was sent to." });
      }
      if (!USERNAME_REGEX.test(username) || username.length < 3 || username.length > 20) {
        return res.status(400).json({ message: "Choose a username of 3–20 letters, numbers or underscores." });
      }
      if (!displayName || displayName.length > 100) return res.status(400).json({ message: "Enter a display name of up to 100 characters." });
      await checkNewPassword(password);
      await finishSignup(email, code, username, displayName, password);
      return res.status(201).json({ message: "Account created. Sign in with your username and password." });
    } catch (error) {
      if (error instanceof SignupError || error instanceof PasswordPolicyError) return res.status(error.status).json({ message: error.message });
      console.error("Signup completion failed");
      return res.status(500).json({ message: "Unable to complete signup. Request a fresh link and try again." });
    }
  });

  app.post("/api/auth/login", ...loginLimits, async (req: Request, res: Response) => {
    try {
      const { username: rawUsername, password } = req.body;
      const username = typeof rawUsername === "string" ? rawUsername.trim().toLowerCase() : rawUsername;
      if (!username || !password) {
        return res.status(400).json({ message: "Username and password are required" });
      }

      const dbUser = await storage.getUserByUsername(username);
      if (!dbUser || !dbUser.email) {
        return res.status(401).json({ message: "Invalid credentials" });
      }

      const reply = await authRequest("token?grant_type=password", { email: dbUser.email, password });
      const session = reply.ok ? await reply.json() : null;
      if (!session?.access_token || session.user?.id !== dbUser.authId) {
        return res.status(401).json({ message: "Invalid credentials" });
      }
      const token = issueAppToken(session.access_token);
      if (wantsBrowserSession(req)) {
        setBrowserSession(res, token);
        return res.json(toSafeUser(dbUser));
      }
      return res.json({ ...toSafeUser(dbUser), token });
    } catch (err: any) {
      console.error("Login error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  // Upgrade tokens held by browsers using the previous release without requiring a new login.
  app.post("/api/auth/browser-session", requireAuth, (req, res) => {
    if (!wantsBrowserSession(req) || !req.get("Authorization")?.startsWith("Bearer ")) return res.sendStatus(400);
    setBrowserSession(res, sessionToken(req)!);
    return res.json(toSafeUser(req.user!));
  });

  app.post("/api/auth/logout", async (req: Request, res: Response) => {
    try {
      const token = sessionToken(req);
      if (wantsBrowserSession(req)) clearBrowserSession(res);
      const session = token ? readAppToken(token) : null;
      if (session) await supabase.auth.admin.signOut(session.providerToken, "local");
    } catch (err) {
      console.error("Logout signOut error");
    }
    return res.json({ message: "Logged out" });
  });

  app.get("/api/auth/me", requireAuth, (req, res) => {
    return res.json(toSafeUser(req.user!));
  });

  app.post("/api/auth/forgot-password", ...forgotPasswordLimits, async (req: Request, res: Response) => {
    try {
      const { email } = req.body;
      if (typeof email !== "string" || !email.trim()) {
        return res.status(400).json({ message: "Email is required" });
      }
      const appUrl = process.env.APP_URL?.replace(/\/$/, "");
      if (!appUrl) {
        console.error("APP_URL env var is not set — password reset emails will not work");
        return res.status(500).json({ message: "Password reset is not configured. Contact the app administrator." });
      }
      await sendRecoveryEmail(email.trim(), appUrl);
      // Always return 200 — don't reveal whether the email exists
      return res.json({ message: "If an account with that email exists, a reset link has been sent" });
    } catch (err: any) {
      console.error("Recovery email request failed");
      return res.json({ message: "If an account with that email exists, a reset link has been sent" });
    }
  });

  app.post("/api/auth/reset-password", ...resetPasswordLimits, async (req: Request, res: Response) => {
    try {
      const { email, code, newPassword } = req.body;
      if (typeof email !== "string" || !email.trim() || typeof code !== "string" || !code) {
        return res.status(400).json({ message: "Request a new password reset email and open its link." });
      }
      await checkNewPassword(newPassword);
      if (!await finishRecovery(email.trim(), code, newPassword)) {
        return res.status(400).json({ message: "Check the email address and password or request a fresh reset link." });
      }
      return res.json({ message: "Password updated successfully" });
    } catch (err: any) {
      if (err instanceof PasswordPolicyError) return res.status(err.status).json({ message: err.message });
      console.error("Password reset failed");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.post("/api/auth/change-password", requireAuth, ...changePasswordLimits, async (req: Request, res: Response) => {
    try {
      const user = req.user!;
      const { currentPassword, newPassword } = req.body;
      if (!currentPassword || !newPassword) {
        return res.status(400).json({ message: "Current and new password are required" });
      }
      if (newPassword.length < 8) {
        return res.status(400).json({ message: "New password must be at least 8 characters" });
      }
      if (!user.email) {
        return res.status(400).json({ message: "No email associated with this account" });
      }

      const verified = await authRequest("token?grant_type=password", { email: user.email, password: currentPassword });
      const session = verified.ok ? await verified.json() : null;
      if (!session?.access_token || session.user?.id !== user.authId) {
        return res.status(401).json({ message: "Current password is incorrect" });
      }
      await checkNewPassword(newPassword);
      const updated = await authRequest("user", { password: newPassword, current_password: currentPassword }, session.access_token, "PUT");
      if (!updated.ok) return res.status(400).json({ message: "Choose a different new password and try again." });
      return res.json({ message: "Password updated successfully" });
    } catch (err: any) {
      if (err instanceof PasswordPolicyError) return res.status(err.status).json({ message: err.message });
      console.error("Change password error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  // === GROUP ROUTES ===
  app.post("/api/groups", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const input = insertGroupSchema.safeParse(req.body);
      if (!input.success || !input.data.name.trim()) return res.status(400).json({ message: "Enter a valid group name and details" });
      const group = await storage.createGroup(input.data, user.id);
      return res.json(group);
    } catch (err: any) {
      console.error("Create group error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.get("/api/groups", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      return await streamJson(res, ledgerReads.groups(user.id));
    } catch (err: any) {
      console.error("Get groups error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.get("/api/groups/:id", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const groupId = parseInt(req.params.id as string);
      const group = await storage.getGroup(groupId, user.id);
      if (!group) return res.status(403).json({ message: "Not a member of this group" });
      return res.json(group);
    } catch (err: any) {
      console.error("Get group error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.get("/api/groups/:id/members", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const groupId = parseInt(req.params.id as string);
      const isMember = await storage.isGroupMember(groupId, user.id);
      if (!isMember) return res.status(403).json({ message: "Not a member" });

      return await streamJson(res, ledgerReads.members(groupId, user.id));
    } catch (err: any) {
      console.error("Get members error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.post("/api/groups/join", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const { inviteCode } = req.body;
      if (typeof inviteCode !== "string" || !inviteCode.trim()) {
        return res.status(400).json({ message: "Invite code required" });
      }
      const group = await storage.joinGroup(inviteCode.trim().toUpperCase(), user.id);
      return res.json(group);
    } catch (err: any) {
      if (err instanceof MembershipError) return res.status(err.status).json({ message: err.message });
      console.error("Join group error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.post("/api/groups/:id/invite/rotate", requireAuth, async (req, res) => {
    try {
      const inviteCode = await storage.rotateGroupInvite(Number(req.params.id), req.user!.id);
      return res.json({ inviteCode });
    } catch (err) {
      if (err instanceof MembershipError || err instanceof LedgerError) return res.status(err.status).json({ message: err.message });
      return res.status(500).json({ message: "Could not replace the invite code" });
    }
  });

  app.post("/api/groups/:id/leave", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const groupId = parseInt(req.params.id as string);
      await storage.removeGroupMember(groupId, user.id, "left", user.id);
      return res.json({ message: "Left group" });
    } catch (err: any) {
      if (err instanceof MembershipError) return res.status(err.status).json({ message: err.message });
      console.error("Leave group error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.delete("/api/groups/:id/members/:userId", requireAuth, async (req, res) => {
    try {
      const actor = req.user!;
      const groupId = parseInt(req.params.id as string);
      const targetUserId = parseInt(req.params.userId as string);

      const group = await storage.removeGroupMember(groupId, targetUserId, "removed", actor.id);
      return res.json({ message: "Member removed", inviteCode: group.inviteCode });
    } catch (err: any) {
      if (err instanceof MembershipError) return res.status(err.status).json({ message: err.message });
      console.error("Remove member error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  // === EXPENSE ROUTES ===
  app.post("/api/groups/:id/expenses", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const groupId = parseInt(req.params.id as string);
      const isMember = await storage.isGroupMember(groupId, user.id);
      if (!isMember) return res.status(403).json({ message: "Not a member" });

      const metadata = expenseMetadata(req.body);
      const { amount, paidById, splitType, splits } = expenseAllocation(req.body);
      const expense = await storage.createExpense(
        { ...metadata, groupId, amount: String(amount), paidById, splitType }, splits, user.id
      );

      return res.json({ ...expense, amount: parseFloat(expense.amount) });
    } catch (err: any) {
      if (err instanceof LedgerError) return res.status(err.status).json({ message: err.message });
      console.error("Create expense error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.get("/api/groups/:id/expenses", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const groupId = parseInt(req.params.id as string);
      const isMember = await storage.isGroupMember(groupId, user.id);
      if (!isMember) return res.status(403).json({ message: "Not a member" });

      return await streamJson(res, ledgerReads.expenses(groupId, user.id));
    } catch (err: any) {
      console.error("Get expenses error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.delete("/api/expenses/:id", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const id = parseInt(req.params.id as string);

      // Authorization: verify user is a member of the group this expense belongs to
      const expense = await storage.getExpense(id);
      if (!expense) return res.status(404).json({ message: "Expense not found" });

      const isMember = await storage.isGroupMember(expense.groupId, user.id);
      if (!isMember) return res.status(403).json({ message: "Not a member of this group" });

      await storage.deleteExpense(id, expense.groupId, user.id);
      return res.json({ message: "Deleted" });
    } catch (err: any) {
      if (err instanceof LedgerError) return res.status(err.status).json({ message: err.message });
      console.error("Delete expense error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.patch("/api/expenses/:id", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const id = parseInt(req.params.id as string);

      const expense = await storage.getExpense(id);
      if (!expense) return res.status(404).json({ message: "Expense not found" });

      const isMember = await storage.isGroupMember(expense.groupId, user.id);
      if (!isMember) return res.status(403).json({ message: "Not a member of this group" });

      const updated = await storage.updateExpense(id, expense.groupId, user.id, {
        ...expenseMetadata(req.body),
        allocation: req.body.metadataOnly === true ? undefined : expenseAllocation(req.body),
      });

      return res.json({ ...updated, amount: parseFloat(updated.amount) });
    } catch (err: any) {
      if (err instanceof LedgerError) return res.status(err.status).json({ message: err.message });
      console.error("Update expense error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  // === SETTLEMENT ROUTES ===
  app.post("/api/groups/:id/settlements", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const groupId = parseInt(req.params.id as string);
      const isMember = await storage.isGroupMember(groupId, user.id);
      if (!isMember) return res.status(403).json({ message: "Not a member" });

      const settlement = await storage.createSettlement({
        groupId,
        paidById: memberId(req.body.paidById),
        paidToId: memberId(req.body.paidToId),
        amount: String(positiveAmount(req.body.amount)),
        notes: req.body.notes,
      }, user.id);
      return res.json({ ...settlement, amount: parseFloat(settlement.amount) });
    } catch (err: any) {
      if (err instanceof LedgerError) return res.status(err.status).json({ message: err.message });
      console.error("Create settlement error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.get("/api/groups/:id/settlements", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const groupId = parseInt(req.params.id as string);
      const isMember = await storage.isGroupMember(groupId, user.id);
      if (!isMember) return res.status(403).json({ message: "Not a member" });

      return await streamJson(res, ledgerReads.settlements(groupId, user.id));
    } catch (err: any) {
      console.error("Get settlements error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.delete("/api/settlements/:id", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const id = parseInt(req.params.id as string);

      const settlement = await storage.getSettlement(id);
      if (!settlement) return res.status(404).json({ message: "Settlement not found" });

      const isMember = await storage.isGroupMember(settlement.groupId, user.id);
      if (!isMember) return res.status(403).json({ message: "Not a member of this group" });

      await storage.deleteSettlement(id, settlement.groupId, user.id);
      return res.json({ message: "Deleted" });
    } catch (err: any) {
      if (err instanceof LedgerError) return res.status(err.status).json({ message: err.message });
      console.error("Delete settlement error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  // === BALANCE ROUTES ===
  app.get("/api/groups/:id/balances", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const groupId = parseInt(req.params.id as string);
      const isMember = await storage.isGroupMember(groupId, user.id);
      if (!isMember) return res.status(403).json({ message: "Not a member" });

      const balances = await storage.getGroupBalances(groupId, user.id);
      return res.json(balances);
    } catch (err: any) {
      console.error("Get balances error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.get("/api/groups/:id/debts", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const groupId = parseInt(req.params.id as string);
      const isMember = await storage.isGroupMember(groupId, user.id);
      if (!isMember) return res.status(403).json({ message: "Not a member" });

      const debts = await storage.getSimplifiedDebts(groupId, user.id);
      return res.json(debts);
    } catch (err: any) {
      console.error("Get debts error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.get("/api/user/balance", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const summary = await ledgerReads.balance(user.id);
      return res.json(summary);
    } catch (err: any) {
      console.error("Get user balance error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  // === ACTIVITY ROUTES ===
  app.get("/api/groups/:id/activity", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const groupId = parseInt(req.params.id as string);
      const isMember = await storage.isGroupMember(groupId, user.id);
      if (!isMember) return res.status(403).json({ message: "Not a member" });

      return await streamJson(res, ledgerReads.activity({ groupId, userId: user.id }));
    } catch (err: any) {
      console.error("Get activity error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.get("/api/activity", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const activity = await ledgerReads.activity({ userId: user.id });
      return res.json(activity);
    } catch (err: any) {
      console.error("Get user activity error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  // === AUDIT LOG ROUTES ===
  app.get("/api/groups/:id/audit", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const groupId = parseInt(req.params.id as string);
      const isMember = await storage.isGroupMember(groupId, user.id);
      if (!isMember) return res.status(403).json({ message: "Not a member" });

      return await streamJson(res, ledgerReads.audit(groupId, user.id));
    } catch (err: any) {
      console.error("Get audit logs error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  // === EXPORT ROUTE ===
  app.get("/api/groups/:id/export", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const groupId = parseInt(req.params.id as string);
      const group = await storage.getGroup(groupId, user.id);
      if (!group) return res.status(403).json({ message: "Not a member" });
      const filename = `${group.name.replace(/[^a-z0-9]/gi, "_")}-export.csv`;
      return await streamCsv(res, user.id, filename, ledgerReads.exportRows(groupId, user.id));
    } catch (err: any) {
      console.error("Export error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  return httpServer;
}
