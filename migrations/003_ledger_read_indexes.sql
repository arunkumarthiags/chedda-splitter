CREATE INDEX IF NOT EXISTS chedda_expenses_group_history_idx ON public.expenses (group_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS chedda_settlements_group_history_idx ON public.settlements (group_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS chedda_audit_group_history_idx ON public.audit_logs (group_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS chedda_expense_splits_expense_idx ON public.expense_splits (expense_id, id);
CREATE INDEX IF NOT EXISTS chedda_members_group_user_idx ON public.group_members (group_id, user_id);
CREATE INDEX IF NOT EXISTS chedda_members_user_group_idx ON public.group_members (user_id, group_id);
