import assert from "node:assert/strict";
import { test } from "node:test";

export function registerLedgerReadCases({ trip, request, sql, getOrigin }) {
  test("full-history arrays and CSV retain all rows across cursor batches; dashboard shows the latest 50", async () => {
    const { owner, guest, group, path } = await trip();
    const when = "2026-01-10T12:00:00.000Z";
    const size = 145;
    // Equal dates span three batches and exercise deterministic tie-breaking.
    await sql`
      with added as (
        insert into expenses (group_id,description,amount,paid_by_id,created_at,notes)
        select ${group.id}, 'Expense ' || n, 4.25, ${owner.id}, ${when}, '=test formula'
        from generate_series(1,${size}::integer) n returning id
      )
      insert into expense_splits (expense_id,user_id,amount)
        select id,${owner.id}::integer,1.25 from added union all select id,${guest.id}::integer,3 from added
    `;
    await sql`
      insert into settlements (group_id, paid_by_id, paid_to_id, amount, created_at)
      select ${group.id}, ${guest.id}, ${owner.id}, 2, ${when}
      from generate_series(1,${size}::integer)
    `;
    await sql`
      insert into audit_logs (group_id,user_id,action,details,created_at)
      select ${group.id}, ${owner.id}, 'test', 'Entry ' || n, ${when}
      from generate_series(1,${size}::integer) n
    `;

    const [expenses, settlements, audit, groupActivity, dashboard, summary] = await Promise.all([
      request(owner, "GET", path + "/expenses"), request(owner, "GET", path + "/settlements"),
      request(owner, "GET", path + "/audit"), request(owner, "GET", path + "/activity"),
      request(owner, "GET", "/activity"), request(owner, "GET", "/user/balance"),
    ]);
    assert.equal(expenses.length, size);
    assert.equal(settlements.length, size);
    assert.equal(audit.filter(x => x.action === "test").length, size);
    for (const entries of [expenses, settlements]) {
      const ids = entries.map(row => row.id);
      assert.equal(new Set(ids).size, size);
      assert.deepEqual(ids, [...ids].sort((a, b) => b - a));
    }
    const peerKeys = ["avatarColor", "displayName", "id", "username"];
    for (const expense of expenses) {
      assert.deepEqual(Object.keys(expense.paidBy).sort(), peerKeys);
      assert.deepEqual(expense.splits.map(x => [x.user.id, x.amount]), [[owner.id, 1.25], [guest.id, 3]]);
      assert.deepEqual(Object.keys(expense.splits[1].user).sort(), peerKeys);
      assert.equal(expense.amount, 4.25);
    }
    assert.deepEqual(Object.keys(settlements[0].paidTo).sort(), peerKeys);
    assert.equal(groupActivity.length, 2 * size);
    assert.equal(dashboard.length, 50);
    assert.deepEqual(dashboard, groupActivity.slice(0, 50));
    assert.deepEqual(summary, { balance: size, owedToYou: size, youOwe: 0 });

    const res = await fetch(getOrigin() + "/api" + path + "/export", {
      headers: { Authorization: "Bearer " + owner.token },
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/csv/);
    const lines = (await res.text()).split("\n");
    assert.equal(lines.length, 1 + 2 * size);
    assert.equal(lines[0], "Type,Date,Description,Category,Amount,PaidBy,Notes");
    assert.equal(lines[1].includes('"Expense 145"'), true);
    assert.equal(lines[size].includes('"Expense 1"'), true);
    assert.match(lines[1], /"'=test formula"$/);
    assert.ok(lines.slice(size + 1).every(line => line.startsWith("settlement,")));
  });
}
