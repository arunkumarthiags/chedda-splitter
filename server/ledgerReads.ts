import type postgres from "postgres";
import type { Activity, Group } from "@shared/schema";
import type { BalanceSummary } from "@shared/balance-summary";

export type ExportRow = {
  type: "expense" | "settlement";
  createdAt: string;
  description: string;
  category: string;
  amount: number;
  paidBy: string;
  notes: string | null;
};

// Keep the peer projection explicit. Account email and authentication fields belong
// exclusively to the user's own account endpoints.
export function createLedgerReads(sql: postgres.Sql) {
  function profile(alias: string, includeUsername = true) {
    const value = (column: string) => sql(alias + "." + column);
    return sql`jsonb_build_object(
      'id', ${value("id")}, 'displayName', ${value("display_name")}, 'avatarColor', ${value("avatar_color")}
      ${includeUsername ? sql`, 'username', ${value("username")}` : sql``}
    )`;
  }

  // Resolve membership inside the cursor snapshot, even when access changed
  // between route authorization and the actual read.
  function visibleGroup(groupId: number, userId: number) {
    return sql`(select group_id from group_members where group_id = ${groupId} and user_id = ${userId} limit 1)`;
  }

  function activity(scope: { userId: number; groupId?: number }) {
    const filter = scope.groupId !== undefined
      ? sql`= ${visibleGroup(scope.groupId, scope.userId)}`
      : sql`in (select group_id from group_members where user_id = ${scope.userId})`;
    return sql<Activity[]>`
      select * from (
        select e.id, 'expense' as type, e.description, e.amount::float8 as amount,
          e.created_at as "createdAt", ${profile("payer", false)} as "user", g.name as "groupName",
          g.id as "groupId", 'paid $' || round(e.amount, 2)::text || ' for ' || e.description as details
        from expenses e join groups g on g.id = e.group_id join users payer on payer.id = e.paid_by_id
        where e.group_id ${filter}
        union all
        select s.id + 100000, 'settlement', payer.display_name || ' paid ' || payee.display_name,
          s.amount::float8, s.created_at, ${profile("payer", false)}, g.name, g.id,
          'settled $' || round(s.amount, 2)::text
        from settlements s join groups g on g.id = s.group_id join users payer on payer.id = s.paid_by_id
        join users payee on payee.id = s.paid_to_id
        where s.group_id ${filter}
      ) items order by "createdAt" desc, id desc, type
      ${scope.groupId === undefined ? sql`limit 50` : sql``}
    `;
  }

  return {
    groups(userId: number) {
      return sql<Group[]>`
        select g.id, g.name, g.description, g.category, g.created_by as "createdBy",
          g.created_at as "createdAt", g.invite_code as "inviteCode"
        from group_members m join groups g on g.id = m.group_id where m.user_id = ${userId}
        order by m.id
      `;
    },
    members(groupId: number, userId: number) {
      return sql`
        select m.id, m.group_id as "groupId", m.user_id as "userId", m.joined_at as "joinedAt",
          ${profile("u")} as "user"
        from group_members m join users u on u.id = m.user_id
        where m.group_id = ${visibleGroup(groupId, userId)} order by m.id
      `;
    },
    expenses(groupId: number, userId: number) {
      return sql`
        select e.id, e.group_id as "groupId", e.description, e.amount::float8 as amount,
          e.paid_by_id as "paidById", e.category, e.split_type as "splitType", e.created_at as "createdAt",
          e.notes, ${profile("payer")} as "paidBy",
          coalesce((
            select jsonb_agg(jsonb_build_object('id', s.id, 'expenseId', s.expense_id, 'userId', s.user_id,
              'amount', s.amount, 'user', ${profile("participant")}) order by s.id)
            from expense_splits s join users participant on participant.id = s.user_id
            where s.expense_id = e.id
          ), '[]'::jsonb) as splits
        from expenses e join users payer on payer.id = e.paid_by_id
        where e.group_id = ${visibleGroup(groupId, userId)} order by e.created_at desc, e.id desc
      `;
    },
    settlements(groupId: number, userId: number) {
      return sql`
        select s.id, s.group_id as "groupId", s.paid_by_id as "paidById", s.paid_to_id as "paidToId",
          s.amount::float8 as amount, s.created_at as "createdAt", s.notes,
          ${profile("payer")} as "paidBy", ${profile("payee")} as "paidTo"
        from settlements s join users payer on payer.id = s.paid_by_id join users payee on payee.id = s.paid_to_id
        where s.group_id = ${visibleGroup(groupId, userId)} order by s.created_at desc, s.id desc
      `;
    },
    audit(groupId: number, userId: number) {
      return sql`
        select a.id, a.group_id as "groupId", a.user_id as "userId", a.action, a.details,
          a.created_at as "createdAt", ${profile("actor", false)} as "user"
        from audit_logs a join users actor on actor.id = a.user_id
        where a.group_id = ${visibleGroup(groupId, userId)} order by a.created_at desc, a.id desc
      `;
    },
    activity,
    async balance(userId: number): Promise<BalanceSummary> {
      const [summary] = await sql<BalanceSummary[]>`
        with my_groups as (select distinct group_id from group_members where user_id = ${userId}),
        entries(group_id, amount) as (
          select e.group_id, e.amount from expenses e join my_groups g using (group_id)
            where e.paid_by_id = ${userId}
          union all
          select e.group_id, -s.amount from expense_splits s join expenses e on e.id = s.expense_id
            join my_groups g using (group_id) where s.user_id = ${userId}
          union all
          select s.group_id, s.amount from settlements s join my_groups g using (group_id)
            where s.paid_by_id = ${userId}
          union all
          select s.group_id, -s.amount from settlements s join my_groups g using (group_id)
            where s.paid_to_id = ${userId}
        ), totals as (select round(sum(amount), 2) as amount from entries group by group_id)
        select coalesce(sum(amount), 0)::float8 as balance,
          coalesce(sum(amount) filter (where amount > 0), 0)::float8 as "owedToYou",
          coalesce(-sum(amount) filter (where amount < 0), 0)::float8 as "youOwe" from totals
      `;
      return summary;
    },
    exportRows(groupId: number, userId: number) {
      // CSV needs names and amounts only. It never hydrates full user or split objects.
      return sql<ExportRow[]>`
        select * from (
          select 'expense' as type, e.created_at as "createdAt", e.description, e.category,
            e.amount::float8 as amount, p.display_name as "paidBy", e.notes, e.id
          from expenses e join users p on p.id = e.paid_by_id where e.group_id = ${visibleGroup(groupId, userId)}
          union all
          select 'settlement', s.created_at, p.display_name || ' → ' || t.display_name, '',
            s.amount::float8, p.display_name, s.notes, s.id
          from settlements s join users p on p.id = s.paid_by_id join users t on t.id = s.paid_to_id
          where s.group_id = ${visibleGroup(groupId, userId)}
        ) items order by type, "createdAt" desc, id desc
      `;
    },
  };
}
