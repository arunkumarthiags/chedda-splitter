import { quoteCsvText } from "./csv";
import type { Express, Request, Response, NextFunction } from "express";
import type { Server } from "http";
import rateLimit from "express-rate-limit";
import { expenseSplits, LedgerError, memberId, positiveAmount } from "@shared/ledger";
import { MembershipError, storage } from "./storage";
import { finishRecovery, sendRecoveryEmail } from "./passwordRecovery";
import { supabase } from "./supabase";
import type { User } from "@shared/schema";

declare global {
  namespace Express {
    interface Request {
      user?: User;
    }
  }
}

function toSafeUser(user: User) {
  const { password: _p, authId: _a, ...safe } = user;
  return safe;
}

async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ message: "Not authenticated" });
  }
  const token = authHeader.slice(7);
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) {
    return res.status(401).json({ message: "Not authenticated" });
  }
  const dbUser = await storage.getUserByAuthId(data.user.id);
  if (!dbUser) {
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

const USERNAME_REGEX = /^[a-zA-Z0-9_]+$/;

// Rate limiters
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many attempts, please try again later" },
});

const resetPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many reset attempts, please try again later" },
});

const forgotPasswordLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many password reset requests, please try again later" },
});

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  // === AUTH ROUTES ===
  app.post("/api/auth/register", authLimiter, async (req, res) => {
    try {
      const { username: rawUsername, password, displayName, email } = req.body;
      const username = typeof rawUsername === "string" ? rawUsername.trim().toLowerCase() : rawUsername;
      if (!username || !password || !displayName || !email) {
        return res.status(400).json({ message: "All fields are required" });
      }
      if (username.length < 3 || username.length > 20) {
        return res.status(400).json({ message: "Username must be 3–20 characters" });
      }
      if (!USERNAME_REGEX.test(username)) {
        return res.status(400).json({ message: "Username may only contain letters, numbers, and underscores" });
      }
      if (password.length < 8) {
        return res.status(400).json({ message: "Password must be at least 8 characters" });
      }

      const existing = await storage.getUserByUsername(username);
      if (existing) {
        return res.status(400).json({ message: "Username already taken" });
      }

      let authData, createError;
      try {
        ({ data: authData, error: createError } = await supabase.auth.admin.createUser({
          email,
          password,
          email_confirm: true,
        }));
      } catch (err: any) {
        console.error("Supabase admin.createUser threw");
        return res.status(500).json({ message: "Could not reach authentication service. Please try again." });
      }

      if (createError || !authData?.user) {
        console.error("Supabase createUser error");
        return res.status(400).json({ message: createError?.message || "Failed to create account" });
      }

      let user;
      try {
        user = await storage.createUser({
          username,
          password: "",
          displayName,
          email,
          authId: authData.user.id,
        });
      } catch (err: any) {
        console.error("DB createUser error");
        // Clean up the Supabase user since the DB insert failed
        await supabase.auth.admin.deleteUser(authData.user.id).catch(() => {});
        return res.status(500).json({ message: "Failed to save account. Please try again." });
      }

      const { data: signInData, error: signInError } = await supabase.auth.signInWithPassword({
        email,
        password,
      });

      if (signInError || !signInData.session) {
        console.error("Supabase signIn after register error");
        return res.status(500).json({ message: "Account created — please sign in manually." });
      }

      return res.json({ ...toSafeUser(user), token: signInData.session.access_token });
    } catch (err: any) {
      console.error("Register unexpected error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.post("/api/auth/login", authLimiter, async (req, res) => {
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

      const { data: signInData, error: signInError } = await supabase.auth.signInWithPassword({
        email: dbUser.email,
        password,
      });

      if (signInError || !signInData.session) {
        return res.status(401).json({ message: "Invalid credentials" });
      }

      return res.json({ ...toSafeUser(dbUser), token: signInData.session.access_token });
    } catch (err: any) {
      console.error("Login error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.post("/api/auth/logout", async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (authHeader?.startsWith("Bearer ")) {
        const token = authHeader.slice(7);
        await supabase.auth.admin.signOut(token);
      }
    } catch (err) {
      console.error("Logout signOut error");
    }
    return res.json({ message: "Logged out" });
  });

  app.get("/api/auth/me", requireAuth, (req, res) => {
    return res.json(toSafeUser(req.user!));
  });

  app.post("/api/auth/forgot-password", forgotPasswordLimiter, async (req, res) => {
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

  app.post("/api/auth/reset-password", resetPasswordLimiter, async (req, res) => {
    try {
      const { email, code, newPassword } = req.body;
      if (typeof email !== "string" || !email.trim() || typeof code !== "string" || !code) {
        return res.status(400).json({ message: "Request a new password reset email and open its link." });
      }
      if (typeof newPassword !== "string" || newPassword.length < 8) {
        return res.status(400).json({ message: "Password must be at least 8 characters" });
      }
      if (!await finishRecovery(email.trim(), code, newPassword)) {
        return res.status(400).json({ message: "Check the email address and password or request a fresh reset link." });
      }
      return res.json({ message: "Password updated successfully" });
    } catch (err: any) {
      console.error("Password reset failed");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.post("/api/auth/change-password", requireAuth, async (req, res) => {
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

      // Verify current password
      const { error: signInError } = await supabase.auth.signInWithPassword({
        email: user.email,
        password: currentPassword,
      });
      if (signInError) {
        return res.status(401).json({ message: "Current password is incorrect" });
      }

      const { error: updateError } = await supabase.auth.admin.updateUserById(
        user.authId!,
        { password: newPassword }
      );
      if (updateError) {
        console.error("Change password update error");
        return res.status(500).json({ message: "Failed to update password" });
      }

      return res.json({ message: "Password updated successfully" });
    } catch (err: any) {
      console.error("Change password error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  // === GROUP ROUTES ===
  app.post("/api/groups", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const group = await storage.createGroup(req.body, user.id);
      return res.json(group);
    } catch (err: any) {
      console.error("Create group error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.get("/api/groups", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const groups = await storage.getUserGroups(user.id);
      return res.json(groups);
    } catch (err: any) {
      console.error("Get groups error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.get("/api/groups/:id", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const groupId = parseInt(req.params.id as string);
      const isMember = await storage.isGroupMember(groupId, user.id);
      if (!isMember) return res.status(403).json({ message: "Not a member of this group" });

      const group = await storage.getGroup(groupId);
      if (!group) return res.status(404).json({ message: "Group not found" });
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

      const members = await storage.getGroupMembers(groupId);
      const safeMems = members.map(m => ({ ...m, user: toSafeUser(m.user) }));
      return res.json(safeMems);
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

      const expenses = await storage.getGroupExpenses(groupId);
      const safe = expenses.map(e => ({
        ...e,
        amount: parseFloat(e.amount),
        paidBy: toSafeUser(e.paidBy),
        splits: e.splits.map(s => ({ ...s, amount: parseFloat(s.amount), user: toSafeUser(s.user) })),
      }));
      return res.json(safe);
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

      const settlements = await storage.getGroupSettlements(groupId);
      const safe = settlements.map(s => ({
        ...s,
        amount: parseFloat(s.amount),
        paidBy: toSafeUser(s.paidBy),
        paidTo: toSafeUser(s.paidTo),
      }));
      return res.json(safe);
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

      const balances = await storage.getGroupBalances(groupId);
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

      const debts = await storage.getSimplifiedDebts(groupId);
      return res.json(debts);
    } catch (err: any) {
      console.error("Get debts error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.get("/api/user/balance", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const summary = await storage.getUserBalanceSummary(user.id);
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

      const activity = await storage.getGroupActivity(groupId);
      return res.json(activity);
    } catch (err: any) {
      console.error("Get activity error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  app.get("/api/activity", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const activity = await storage.getUserActivity(user.id);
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

      const logs = await storage.getGroupAuditLogs(groupId);
      return res.json(logs);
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
      const isMember = await storage.isGroupMember(groupId, user.id);
      if (!isMember) return res.status(403).json({ message: "Not a member" });

      const [group, expenses, groupSettlements] = await Promise.all([
        storage.getGroup(groupId),
        storage.getGroupExpenses(groupId),
        storage.getGroupSettlements(groupId),
      ]);

      const rows: string[] = [
        ["Type", "Date", "Description", "Category", "Amount", "PaidBy", "Notes"].join(","),
      ];

      for (const e of expenses) {
        rows.push([
          "expense",
          quoteCsvText(new Date(e.createdAt).toLocaleDateString()),
          quoteCsvText(e.description),
          quoteCsvText(e.category),
          parseFloat(e.amount).toFixed(2),
          quoteCsvText(e.paidBy.displayName),
          quoteCsvText(e.notes ?? ""),
        ].join(","));
      }

      for (const s of groupSettlements) {
        rows.push([
          "settlement",
          quoteCsvText(new Date(s.createdAt).toLocaleDateString()),
          quoteCsvText(`${s.paidBy.displayName} → ${s.paidTo.displayName}`),
          "",
          parseFloat(s.amount).toFixed(2),
          quoteCsvText(s.paidBy.displayName),
          quoteCsvText(s.notes ?? ""),
        ].join(","));
      }

      const filename = `${(group?.name ?? "group").replace(/[^a-z0-9]/gi, "_")}-export.csv`;
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      return res.send(rows.join("\n"));
    } catch (err: any) {
      console.error("Export error");
      return res.status(500).json({ message: "Something went wrong" });
    }
  });

  return httpServer;
}
