import { summarizeGroupBalances, type BalanceSummary } from "@shared/balance-summary";
import {
  type User, type InsertUser, users,
  type Group, type InsertGroup, groups,
  type GroupMember, groupMembers,
  type Expense, type InsertExpense, expenses,
  type ExpenseSplit, expenseSplits,
  type Settlement, type InsertSettlement, settlements,
  type AuditLog, auditLogs,
  type Balance, type SimplifiedDebt, type Activity,
} from "@shared/schema";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { eq, and, desc, sql } from "drizzle-orm";
import crypto from "crypto";
import { expenseSplits as validateSplits, LedgerError, positiveAmount } from "@shared/ledger";

const client = postgres(process.env.DATABASE_URL!, {
  ssl: process.env.NODE_ENV === "production" ? "require" : false,
});
export const db = drizzle(client);

type LedgerTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type SplitAmount = { userId: number; amount: number };
type ExpenseUpdate = {
  description: string;
  category: string;
  notes?: string;
  allocation?: { amount: number; paidById: number; splitType: string; splits: SplitAmount[] };
};

async function lockLedger(tx: LedgerTransaction, groupId: number, actorId: number, participants: number[] = []) {
  // Membership changes take the same lock. Validate membership again after acquiring it.
  await tx.select({ id: groups.id }).from(groups).where(eq(groups.id, groupId)).for("update");
  const rows = await tx.select({ id: groupMembers.userId }).from(groupMembers).where(eq(groupMembers.groupId, groupId));
  const active = new Set(rows.map(row => row.id));
  if (!active.has(actorId)) throw new LedgerError("Not a member of this group", 403);
  if (participants.some(id => !active.has(id))) throw new LedgerError("Select current group members for all participants");
}

async function insertSplits(tx: LedgerTransaction, expenseId: number, splits: SplitAmount[]) {
  await tx.insert(expenseSplits).values(splits.map(s => ({ expenseId, userId: s.userId, amount: String(s.amount) })));
}

async function ledgerAudit(tx: LedgerTransaction, groupId: number, actorId: number, action: string, detail: string) {
  const [actor] = await tx.select({ name: users.displayName }).from(users).where(eq(users.id, actorId));
  await tx.insert(auditLogs).values({ groupId, userId: actorId, action, details: `${actor.name} ${detail}`, createdAt: new Date().toISOString() });
}


const AVATAR_COLORS = [
  "#1B9C85", "#E8AA42", "#4A6FA5", "#D35D6E", "#6C5B7B",
  "#45B7D1", "#F38181", "#AA96DA", "#FCBAD3", "#A8D8EA",
];

function generateInviteCode(): string {
  return crypto.randomBytes(6).toString("hex").toUpperCase();
}

function getRandomColor(): string {
  return AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
}

export class MembershipError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

// A participant's historical share remains in the ledger after their access ends.
async function readGroupBalances(connection: Pick<typeof db, "execute">, groupId: number): Promise<Balance[]> {
  const rows = await connection.execute(sql`
    with entries(user_id, amount) as (
      select paid_by_id, amount from expenses where group_id = ${groupId}
      union all
      select s.user_id, -s.amount from expense_splits s
        join expenses e on e.id = s.expense_id where e.group_id = ${groupId}
      union all
      select paid_by_id, amount from settlements where group_id = ${groupId}
      union all
      select paid_to_id, -amount from settlements where group_id = ${groupId}
    ), totals as (
      select user_id, round(sum(amount), 2) as amount from entries group by user_id
    ), current_members as (
      select user_id, min(id) as membership_id from group_members
        where group_id = ${groupId} group by user_id
    )
    select u.id, u.display_name, u.avatar_color, coalesce(t.amount, 0) as amount,
      m.membership_id is not null as is_current
    from current_members m full join totals t using (user_id)
    join users u on u.id = coalesce(t.user_id, m.user_id)
    where m.membership_id is not null or t.amount <> 0
    order by m.membership_id nulls last, u.id
  `);
  return rows.map(row => ({
    userId: Number(row.id), displayName: String(row.display_name), avatarColor: String(row.avatar_color),
    amount: Number(row.amount), isCurrentMember: row.is_current === true,
  }));
}

export interface IStorage {
  // Users
  getUser(id: number): Promise<User | undefined>;
  getUserByUsername(username: string): Promise<User | undefined>;
  getUserByAuthId(authId: string): Promise<User | undefined>;
  getUserByEmail(email: string): Promise<User | undefined>;
  createUser(user: InsertUser & { authId?: string }): Promise<User>;

  // Groups
  createGroup(group: InsertGroup, userId: number): Promise<Group>;
  getGroup(id: number): Promise<Group | undefined>;
  getUserGroups(userId: number): Promise<Group[]>;
  getGroupMembers(groupId: number): Promise<(GroupMember & { user: User })[]>;
  joinGroup(code: string, userId: number): Promise<Group>;
  removeGroupMember(groupId: number, userId: number, action: "left" | "removed", actorId: number): Promise<Group>;
  isGroupMember(groupId: number, userId: number): Promise<boolean>;

  // Expenses
  createExpense(expense: InsertExpense, splits: SplitAmount[], actorId: number): Promise<Expense>;
  getExpense(id: number): Promise<Expense | undefined>;
  getGroupExpenses(groupId: number): Promise<(Expense & { paidBy: User; splits: (ExpenseSplit & { user: User })[] })[]>;
  updateExpense(id: number, groupId: number, actorId: number, data: ExpenseUpdate): Promise<Expense>;
  deleteExpense(id: number, groupId: number, actorId: number): Promise<void>;

  // Settlements
  createSettlement(settlement: InsertSettlement, actorId: number): Promise<Settlement>;
  getSettlement(id: number): Promise<Settlement | undefined>;
  getGroupSettlements(groupId: number): Promise<(Settlement & { paidBy: User; paidTo: User })[]>;
  deleteSettlement(id: number, groupId: number, userId: number): Promise<void>;

  // Balances
  getGroupBalances(groupId: number): Promise<Balance[]>;
  getSimplifiedDebts(groupId: number): Promise<SimplifiedDebt[]>;
  getUserBalanceSummary(userId: number): Promise<BalanceSummary>;

  // Activity
  getGroupActivity(groupId: number): Promise<Activity[]>;
  getUserActivity(userId: number): Promise<Activity[]>;

  // Audit Logs
  createAuditLog(groupId: number, userId: number, action: string, details: string): Promise<void>;
  getGroupAuditLogs(groupId: number): Promise<(AuditLog & { user: { id: number; displayName: string; avatarColor: string } })[]>;
}

export class DatabaseStorage implements IStorage {
  // Users
  async getUser(id: number): Promise<User | undefined> {
    const rows = await db.select().from(users).where(eq(users.id, id));
    return rows[0];
  }

  async getUserByUsername(username: string): Promise<User | undefined> {
    const rows = await db.select().from(users).where(sql`lower(${users.username}) = lower(${username})`);
    return rows[0];
  }

  async getUserByAuthId(authId: string): Promise<User | undefined> {
    const rows = await db.select().from(users).where(eq(users.authId, authId));
    return rows[0];
  }

  async getUserByEmail(email: string): Promise<User | undefined> {
    const rows = await db.select().from(users).where(eq(users.email, email));
    return rows[0];
  }

  async createUser(insertUser: InsertUser & { authId?: string }): Promise<User> {
    const rows = await db.insert(users).values({
      ...insertUser,
      avatarColor: getRandomColor(),
    }).returning();
    return rows[0];
  }

  // Groups
  async createGroup(group: InsertGroup, userId: number): Promise<Group> {
    const now = new Date().toISOString();
    const newGroupRows = await db.insert(groups).values({
      ...group,
      createdBy: userId,
      createdAt: now,
      inviteCode: generateInviteCode(),
    }).returning();
    const newGroup = newGroupRows[0];

    // Add creator as member
    await db.insert(groupMembers).values({
      groupId: newGroup.id,
      userId: userId,
      joinedAt: now,
    });

    // Audit log
    const userRows = await db.select().from(users).where(eq(users.id, userId));
    const actorName = userRows[0]?.displayName ?? "Someone";
    await this.createAuditLog(newGroup.id, userId, "group_created", `${actorName} created group "${newGroup.name}"`);

    return newGroup;
  }

  async getGroup(id: number): Promise<Group | undefined> {
    const rows = await db.select().from(groups).where(eq(groups.id, id));
    return rows[0];
  }

  async getUserGroups(userId: number): Promise<Group[]> {
    const memberRows = await db.select().from(groupMembers).where(eq(groupMembers.userId, userId));
    if (memberRows.length === 0) return [];

    const groupIds = memberRows.map(m => m.groupId);
    const result: Group[] = [];
    for (const gid of groupIds) {
      const rows = await db.select().from(groups).where(eq(groups.id, gid));
      if (rows[0]) result.push(rows[0]);
    }
    return result;
  }

  async getGroupMembers(groupId: number): Promise<(GroupMember & { user: User })[]> {
    const members = await db.select().from(groupMembers).where(eq(groupMembers.groupId, groupId));
    const result: (GroupMember & { user: User })[] = [];
    for (const m of members) {
      const userRows = await db.select().from(users).where(eq(users.id, m.userId));
      if (userRows[0]) {
        result.push({ ...m, user: userRows[0] });
      }
    }
    return result;
  }

  async joinGroup(code: string, userId: number): Promise<Group> {
    return db.transaction(async tx => {
      const [group] = await tx.select().from(groups).where(eq(groups.inviteCode, code)).for("update");
      if (!group) throw new MembershipError(404, "Invalid invite code");
      const [existing] = await tx.select({ id: groupMembers.id }).from(groupMembers)
        .where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.userId, userId)));
      if (existing) throw new MembershipError(400, "Already a member of this group");

      const now = new Date().toISOString();
      await tx.insert(groupMembers).values({ groupId: group.id, userId, joinedAt: now });
      const [member] = await tx.select({ name: users.displayName }).from(users).where(eq(users.id, userId));
      await tx.insert(auditLogs).values({
        groupId: group.id, userId, action: "member_joined",
        details: `${member.name} joined the group`, createdAt: now,
      });
      return group;
    });
  }

  async isGroupMember(groupId: number, userId: number): Promise<boolean> {
    const rows = await db.select().from(groupMembers)
      .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId)));
    return rows.length > 0;
  }

  async removeGroupMember(groupId: number, userId: number, action: "left" | "removed", actorId: number): Promise<Group> {
    return db.transaction(async tx => {
      const [group] = await tx.select().from(groups).where(eq(groups.id, groupId)).for("update");
      if (!group) throw new MembershipError(404, "Group not found");
      const roster = await tx.select({ id: groupMembers.userId, name: users.displayName }).from(groupMembers)
        .innerJoin(users, eq(users.id, groupMembers.userId)).where(eq(groupMembers.groupId, groupId))
        .orderBy(groupMembers.id);
      if (!roster.some(member => member.id === actorId)) {
        throw new MembershipError(403, "Not a member of this group");
      }
      if (action === "removed" && group.createdBy !== actorId) {
        throw new MembershipError(403, "Only the group owner can remove members");
      }
      if ((action === "left") !== (actorId === userId)) {
        throw new MembershipError(400, "Use the leave option to leave the group yourself");
      }
      const target = roster.find(member => member.id === userId);
      if (!target) throw new MembershipError(404, "User is not a member of this group");
      const balances = await readGroupBalances(tx, groupId);
      if (balances.find(member => member.userId === userId)?.amount !== 0) {
        throw new MembershipError(409, `Settle ${target.name}'s outstanding balance before leaving or removing them.`);
      }

      await tx.delete(groupMembers).where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId)));
      const successor = group.createdBy === userId ? roster.find(member => member.id !== userId) : undefined;
      let updatedGroup = group;
      if (action === "removed" || successor) {
        [updatedGroup] = await tx.update(groups).set({
          ...(action === "removed" ? { inviteCode: generateInviteCode() } : {}),
          ...(successor ? { createdBy: successor.id } : {}),
        }).where(eq(groups.id, groupId)).returning();
      }
      const departure = action === "left" ? "left the group" : "was removed from the group";
      const transfer = successor ? `. ${successor.name} is now the group owner` : "";
      await tx.insert(auditLogs).values({
        groupId, userId: actorId, action: action === "left" ? "member_left" : "member_removed",
        details: `${target.name} ${departure}${transfer}`, createdAt: new Date().toISOString(),
      });
      return updatedGroup;
    });
  }

  // Expenses
  async createExpense(expense: InsertExpense, splits: SplitAmount[], actorId: number): Promise<Expense> {
    validateSplits(expense.amount, "exact", splits);
    return db.transaction(async tx => {
      await lockLedger(tx, expense.groupId, actorId, [expense.paidById, ...splits.map(s => s.userId)]);
      const [row] = await tx.insert(expenses).values({ ...expense, createdAt: new Date().toISOString() }).returning();
      await insertSplits(tx, row.id, splits);
      await ledgerAudit(tx, row.groupId, actorId, "expense_created", `added "${row.description}" ($${Number(row.amount).toFixed(2)})`);
      return row;
    });
  }

  async getExpense(id: number): Promise<Expense | undefined> {
    const rows = await db.select().from(expenses).where(eq(expenses.id, id));
    return rows[0];
  }

  async getGroupExpenses(groupId: number): Promise<(Expense & { paidBy: User; splits: (ExpenseSplit & { user: User })[] })[]> {
    const expenseRows = await db.select().from(expenses)
      .where(eq(expenses.groupId, groupId))
      .orderBy(desc(expenses.createdAt));

    const result: (Expense & { paidBy: User; splits: (ExpenseSplit & { user: User })[] })[] = [];

    for (const exp of expenseRows) {
      const paidByRows = await db.select().from(users).where(eq(users.id, exp.paidById));
      if (!paidByRows[0]) continue;

      const splitRows = await db.select().from(expenseSplits).where(eq(expenseSplits.expenseId, exp.id));
      const splitsWithUser: (ExpenseSplit & { user: User })[] = [];

      for (const s of splitRows) {
        const userRows = await db.select().from(users).where(eq(users.id, s.userId));
        if (userRows[0]) {
          splitsWithUser.push({ ...s, user: userRows[0] });
        }
      }

      result.push({ ...exp, paidBy: paidByRows[0], splits: splitsWithUser });
    }

    return result;
  }

  async deleteExpense(id: number, groupId: number, actorId: number): Promise<void> {
    await db.transaction(async tx => {
      await lockLedger(tx, groupId, actorId);
      const condition = and(eq(expenses.id, id), eq(expenses.groupId, groupId));
      const [row] = await tx.select().from(expenses).where(condition);
      if (!row) throw new LedgerError("Expense not found", 404);
      await tx.delete(expenseSplits).where(eq(expenseSplits.expenseId, id));
      await tx.delete(expenses).where(condition);
      await ledgerAudit(tx, groupId, actorId, "expense_deleted", `deleted "${row.description}" ($${Number(row.amount).toFixed(2)})`);
    });
  }

  async updateExpense(id: number, groupId: number, actorId: number, data: ExpenseUpdate): Promise<Expense> {
    const allocation = data.allocation;
    if (allocation) validateSplits(allocation.amount, "exact", allocation.splits);
    return db.transaction(async tx => {
      const participants = allocation ? [allocation.paidById, ...allocation.splits.map(s => s.userId)] : [];
      await lockLedger(tx, groupId, actorId, participants);
      const [row] = await tx.update(expenses).set({
        description: data.description,
        category: data.category,
        notes: data.notes ?? null,
        ...(allocation && { amount: String(allocation.amount), paidById: allocation.paidById, splitType: allocation.splitType }),
      }).where(and(eq(expenses.id, id), eq(expenses.groupId, groupId))).returning();
      if (!row) throw new LedgerError("Expense not found", 404);
      if (allocation) {
        await tx.delete(expenseSplits).where(eq(expenseSplits.expenseId, id));
        await insertSplits(tx, row.id, allocation.splits);
      }
      await ledgerAudit(tx, groupId, actorId, "expense_updated", `updated "${row.description}" ($${Number(row.amount).toFixed(2)})`);
      return row;
    });
  }

  // Settlements

  async createSettlement(settlement: InsertSettlement, actorId: number): Promise<Settlement> {
    const amount = positiveAmount(settlement.amount);
    if (settlement.paidById === settlement.paidToId) throw new LedgerError("Select two different members");
    return db.transaction(async tx => {
      await lockLedger(tx, settlement.groupId, actorId, [settlement.paidById, settlement.paidToId]);
      const [row] = await tx.insert(settlements).values({ ...settlement, createdAt: new Date().toISOString() }).returning();
      const [payer] = await tx.select({ name: users.displayName }).from(users).where(eq(users.id, row.paidById));
      const [recipient] = await tx.select({ name: users.displayName }).from(users).where(eq(users.id, row.paidToId));
      await ledgerAudit(tx, row.groupId, actorId, "settlement_created", `recorded a $${amount.toFixed(2)} payment from ${payer.name} to ${recipient.name}`);
      return row;
    });
  }

  async getSettlement(id: number): Promise<Settlement | undefined> {
    const rows = await db.select().from(settlements).where(eq(settlements.id, id));
    return rows[0];
  }

  async getGroupSettlements(groupId: number): Promise<(Settlement & { paidBy: User; paidTo: User })[]> {
    const rows = await db.select().from(settlements)
      .where(eq(settlements.groupId, groupId))
      .orderBy(desc(settlements.createdAt));

    const result: (Settlement & { paidBy: User; paidTo: User })[] = [];
    for (const s of rows) {
      const paidByRows = await db.select().from(users).where(eq(users.id, s.paidById));
      const paidToRows = await db.select().from(users).where(eq(users.id, s.paidToId));
      if (paidByRows[0] && paidToRows[0]) {
        result.push({ ...s, paidBy: paidByRows[0], paidTo: paidToRows[0] });
      }
    }
    return result;
  }

  async deleteSettlement(id: number, groupId: number, actorId: number): Promise<void> {
    await db.transaction(async tx => {
      await lockLedger(tx, groupId, actorId);
      const [row] = await tx.delete(settlements).where(and(eq(settlements.id, id), eq(settlements.groupId, groupId))).returning();
      if (!row) throw new LedgerError("Settlement not found", 404);
      await ledgerAudit(tx, groupId, actorId, "settlement_deleted", `deleted a $${Number(row.amount).toFixed(2)} settlement`);
    });
  }

  // Balances

  async getGroupBalances(groupId: number): Promise<Balance[]> {
    return readGroupBalances(db, groupId);
  }

  async getSimplifiedDebts(groupId: number): Promise<SimplifiedDebt[]> {
    const balances = await this.getGroupBalances(groupId);

    // Separate into debtors (negative balance = owes) and creditors (positive balance = owed)
    const debtors: { userId: number; displayName: string; avatarColor: string; amount: number }[] = [];
    const creditors: { userId: number; displayName: string; avatarColor: string; amount: number }[] = [];

    for (const b of balances) {
      const balanceCents = Math.round(b.amount * 100);
      if (balanceCents < 0) {
        debtors.push({ ...b, amount: -balanceCents });
      } else if (balanceCents > 0) {
        creditors.push({ ...b, amount: balanceCents });
      }
    }

    // Sort both by amount descending for greedy simplification
    debtors.sort((a, b) => b.amount - a.amount);
    creditors.sort((a, b) => b.amount - a.amount);

    const result: SimplifiedDebt[] = [];
    let i = 0, j = 0;

    while (i < debtors.length && j < creditors.length) {
      const debt = Math.min(debtors[i].amount, creditors[j].amount);
      if (debt > 0) {
        result.push({
          fromUserId: debtors[i].userId,
          fromUserName: debtors[i].displayName,
          fromAvatarColor: debtors[i].avatarColor,
          toUserId: creditors[j].userId,
          toUserName: creditors[j].displayName,
          toAvatarColor: creditors[j].avatarColor,
          amount: debt / 100,
        });
      }
      debtors[i].amount -= debt;
      creditors[j].amount -= debt;
      if (debtors[i].amount === 0) i++;
      if (creditors[j].amount === 0) j++;
    }

    return result;
  }

  async getUserBalanceSummary(userId: number): Promise<BalanceSummary> {
    const userGroups = await this.getUserGroups(userId);
    const amounts: number[] = [];

    for (const g of userGroups) {
      const balances = await this.getGroupBalances(g.id);
      const userBalance = balances.find(b => b.userId === userId);
      if (userBalance) {
        amounts.push(userBalance.amount);
      }
    }

    return summarizeGroupBalances(amounts);
  }

  // Activity
  async getGroupActivity(groupId: number): Promise<Activity[]> {
    const group = await this.getGroup(groupId);
    if (!group) return [];

    const activities: Activity[] = [];

    const expenseRows = await db.select().from(expenses)
      .where(eq(expenses.groupId, groupId))
      .orderBy(desc(expenses.createdAt));

    for (const exp of expenseRows) {
      const userRows = await db.select().from(users).where(eq(users.id, exp.paidById));
      if (userRows[0]) {
        const expAmount = parseFloat(exp.amount as string);
        activities.push({
          id: exp.id,
          type: "expense",
          description: exp.description,
          amount: expAmount,
          createdAt: exp.createdAt,
          user: { id: userRows[0].id, displayName: userRows[0].displayName, avatarColor: userRows[0].avatarColor },
          groupName: group.name,
          groupId: group.id,
          details: `paid $${expAmount.toFixed(2)} for ${exp.description}`,
        });
      }
    }

    const settlementRows = await db.select().from(settlements)
      .where(eq(settlements.groupId, groupId))
      .orderBy(desc(settlements.createdAt));

    for (const s of settlementRows) {
      const paidByRows = await db.select().from(users).where(eq(users.id, s.paidById));
      const paidToRows = await db.select().from(users).where(eq(users.id, s.paidToId));
      if (paidByRows[0] && paidToRows[0]) {
        const sAmount = parseFloat(s.amount as string);
        activities.push({
          id: s.id + 100000,
          type: "settlement",
          description: `${paidByRows[0].displayName} paid ${paidToRows[0].displayName}`,
          amount: sAmount,
          createdAt: s.createdAt,
          user: { id: paidByRows[0].id, displayName: paidByRows[0].displayName, avatarColor: paidByRows[0].avatarColor },
          groupName: group.name,
          groupId: group.id,
          details: `settled $${sAmount.toFixed(2)}`,
        });
      }
    }

    activities.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return activities;
  }

  async getUserActivity(userId: number): Promise<Activity[]> {
    const userGroups = await this.getUserGroups(userId);
    const allActivities: Activity[] = [];

    for (const g of userGroups) {
      const activities = await this.getGroupActivity(g.id);
      allActivities.push(...activities);
    }

    allActivities.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return allActivities.slice(0, 50);
  }

  // Audit Logs
  async createAuditLog(groupId: number, userId: number, action: string, details: string): Promise<void> {
    await db.insert(auditLogs).values({
      groupId,
      userId,
      action,
      details,
      createdAt: new Date().toISOString(),
    });
  }

  async getGroupAuditLogs(groupId: number): Promise<(AuditLog & { user: { id: number; displayName: string; avatarColor: string } })[]> {
    const rows = await db.select().from(auditLogs)
      .where(eq(auditLogs.groupId, groupId))
      .orderBy(desc(auditLogs.createdAt));

    const result: (AuditLog & { user: { id: number; displayName: string; avatarColor: string } })[] = [];
    for (const row of rows) {
      const userRows = await db.select().from(users).where(eq(users.id, row.userId));
      if (userRows[0]) {
        result.push({
          ...row,
          user: { id: userRows[0].id, displayName: userRows[0].displayName, avatarColor: userRows[0].avatarColor },
        });
      }
    }
    return result;
  }
}

export const storage = new DatabaseStorage();
