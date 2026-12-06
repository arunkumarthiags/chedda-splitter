import { createLedgerReads } from "./ledgerReads";
import {
  type User, type InsertUser, users,
  type Group, type InsertGroup, groups,
  groupMembers,
  type Expense, type InsertExpense, expenses,
  expenseSplits,
  type Settlement, type InsertSettlement, settlements,
  auditLogs,
  type Balance, type SimplifiedDebt,
} from "@shared/schema";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { databaseTls } from "./databaseTls";
import { eq, and, sql, inArray } from "drizzle-orm";
import crypto from "crypto";
import { expenseSplits as validateSplits, LedgerError, positiveAmount } from "@shared/ledger";

const databaseUrl = process.env.DATABASE_URL!;
const client = postgres(databaseUrl, {
  ssl: databaseTls(databaseUrl, process.env.NODE_ENV === "production", process.env.DATABASE_CA_CERT),
});
export const db = drizzle(client);
export const ledgerReads = createLedgerReads(client);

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
  return active;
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

export function getRandomColor(): string {
  return AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
}

export class MembershipError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

// A participant's historical share remains in the ledger after their access ends.
async function readGroupBalances(connection: Pick<typeof db, "execute">, groupId: number, actorId: number): Promise<Balance[]> {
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
      m.membership_id is not null as is_current,
      m.membership_id is not null or exists (
        select 1 from audit_logs a where a.group_id = ${groupId} and (
          (a.user_id = u.id and a.action in ('group_created', 'member_joined', 'member_left'))
          or (a.subject_user_id = u.id and a.action = 'member_removed')
        )
      ) as can_settle
    from current_members m full join totals t using (user_id)
    join users u on u.id = coalesce(t.user_id, m.user_id)
    where (m.membership_id is not null or t.amount <> 0)
      and exists (select 1 from current_members where user_id = ${actorId})
    order by m.membership_id nulls last, u.id
  `);
  return rows.map(row => ({
    userId: Number(row.id), displayName: String(row.display_name), avatarColor: String(row.avatar_color),
    amount: Number(row.amount), isCurrentMember: row.is_current === true, canSettle: row.can_settle === true,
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
  getGroup(id: number, memberId: number): Promise<Group | undefined>;
  joinGroup(code: string, userId: number): Promise<Group>;
  rotateGroupInvite(groupId: number, actorId: number): Promise<string>;
  removeGroupMember(groupId: number, userId: number, action: "left" | "removed", actorId: number): Promise<Group>;
  isGroupMember(groupId: number, userId: number): Promise<boolean>;

  // Expenses
  createExpense(expense: InsertExpense, splits: SplitAmount[], actorId: number): Promise<Expense>;
  getExpense(id: number): Promise<Expense | undefined>;
  updateExpense(id: number, groupId: number, actorId: number, data: ExpenseUpdate): Promise<Expense>;
  deleteExpense(id: number, groupId: number, actorId: number): Promise<void>;

  // Settlements
  createSettlement(settlement: InsertSettlement, actorId: number): Promise<Settlement>;
  getSettlement(id: number): Promise<Settlement | undefined>;
  deleteSettlement(id: number, groupId: number, userId: number): Promise<void>;

  // Balances
  getGroupBalances(groupId: number, actorId: number): Promise<Balance[]>;
  getSimplifiedDebts(groupId: number, actorId: number): Promise<SimplifiedDebt[]>;

  // Audit Logs
  createAuditLog(groupId: number, userId: number, action: string, details: string): Promise<void>;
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
    return db.transaction(async tx => {
      const [created] = await tx.insert(groups).values({
        name: group.name, description: group.description, category: group.category,
        createdBy: userId, createdAt: now, inviteCode: generateInviteCode(),
      }).returning();
      await tx.insert(groupMembers).values({ groupId: created.id, userId, joinedAt: now });
      await ledgerAudit(tx, created.id, userId, "group_created", `created group "${created.name}"`);
      return created;
    });
  }

  async getGroup(id: number, memberId: number): Promise<Group | undefined> {
    // Membership and the current invite must come from the same database snapshot.
    const [row] = await db.select({ group: groups }).from(groups)
      .innerJoin(groupMembers, eq(groupMembers.groupId, groups.id))
      .where(and(eq(groups.id, id), eq(groupMembers.userId, memberId))).limit(1);
    return row?.group;
  }

  async joinGroup(code: string, userId: number): Promise<Group> {
    return db.transaction(async tx => {
      const [group] = await tx.select().from(groups).where(eq(groups.inviteCode, code)).for("update");
      if (!group) throw new MembershipError(404, "Invalid invite code");
      const members = await tx.select({ userId: groupMembers.userId }).from(groupMembers)
        .where(and(eq(groupMembers.groupId, group.id), inArray(groupMembers.userId, [group.createdBy, userId])));
      const ownerAbsent = !members.some(member => member.userId === group.createdBy);
      if (ownerAbsent && group.createdBy !== userId) throw new MembershipError(404, "Invalid invite code");
      if (members.some(member => member.userId === userId)) throw new MembershipError(400, "Already a member of this group");

      const now = new Date().toISOString();
      await tx.insert(groupMembers).values({ groupId: group.id, userId, joinedAt: now });
      const [member] = await tx.select({ name: users.displayName }).from(users).where(eq(users.id, userId));
      await tx.insert(auditLogs).values({
        groupId: group.id, userId, action: "member_joined",
        details: `${member.name} joined the group`, createdAt: now,
      });
      // Recover the owner's access while retiring invitations from the closed group.
      if (ownerAbsent) {
        const [restored] = await tx.update(groups).set({ inviteCode: generateInviteCode() })
          .where(eq(groups.id, group.id)).returning();
        return restored;
      }
      return group;
    });
  }

  async rotateGroupInvite(groupId: number, actorId: number): Promise<string> {
    return db.transaction(async tx => {
      await lockLedger(tx, groupId, actorId);
      const [updated] = await tx.update(groups).set({ inviteCode: generateInviteCode() })
        .where(and(eq(groups.id, groupId), eq(groups.createdBy, actorId))).returning({ inviteCode: groups.inviteCode });
      if (!updated) throw new MembershipError(403, "Only the group owner can replace the invite code");
      await ledgerAudit(tx, groupId, actorId, "invite_rotated", "replaced the group invite code");
      return updated.inviteCode;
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
      if (action === "left") {
        const balances = await readGroupBalances(tx, groupId, actorId);
        if (balances.find(member => member.userId === userId)?.amount !== 0) {
          throw new MembershipError(409, `Settle ${target.name}'s outstanding balance before leaving.`);
        }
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
        groupId, userId: actorId, subjectUserId: userId, action: action === "left" ? "member_left" : "member_removed",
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
      const active = await lockLedger(tx, settlement.groupId, actorId);
      if (!active.has(settlement.paidById) || !active.has(settlement.paidToId)) {
        const balances = await readGroupBalances(tx, settlement.groupId, actorId);
        const payer = balances.find(b => b.userId === settlement.paidById);
        const payee = balances.find(b => b.userId === settlement.paidToId);
        // A former member can settle an existing balance, but cannot accrue a new one.
        if (!payer?.canSettle || !payee?.canSettle || (!payer.isCurrentMember && -payer.amount < amount)
          || (!payee.isCurrentMember && payee.amount < amount)) {
          throw new LedgerError("A payment involving a former member must reduce their outstanding balance");
        }
      }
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

  async deleteSettlement(id: number, groupId: number, actorId: number): Promise<void> {
    await db.transaction(async tx => {
      await lockLedger(tx, groupId, actorId);
      const [row] = await tx.delete(settlements).where(and(eq(settlements.id, id), eq(settlements.groupId, groupId))).returning();
      if (!row) throw new LedgerError("Settlement not found", 404);
      await ledgerAudit(tx, groupId, actorId, "settlement_deleted", `deleted a $${Number(row.amount).toFixed(2)} settlement`);
    });
  }

  // Balances

  async getGroupBalances(groupId: number, actorId: number): Promise<Balance[]> {
    return readGroupBalances(db, groupId, actorId);
  }

  async getSimplifiedDebts(groupId: number, actorId: number): Promise<SimplifiedDebt[]> {
    const balances = await this.getGroupBalances(groupId, actorId);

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

}

export const storage = new DatabaseStorage();
