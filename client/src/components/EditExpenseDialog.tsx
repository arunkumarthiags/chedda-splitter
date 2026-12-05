import { allocate, formSplits } from "@shared/ledger";
import { useState, useEffect } from "react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { UserAvatar } from "@/components/UserAvatar";

type Member = { id: number; displayName: string; avatarColor: string; username: string };
type ExpenseSplit = { userId: number; amount: number; user: Member };
type Expense = {
  id: number;
  groupId: number;
  description: string;
  amount: number;
  paidById: number;
  category: string;
  splitType: string;
  notes?: string | null;
  splits: ExpenseSplit[];
};

type Props = {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  expense: Expense | null;
  members: Member[];
  currentUserId: number;
};

export function EditExpenseDialog({ open, onOpenChange, expense, members, currentUserId }: Props) {
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState("");
  const [paidById, setPaidById] = useState(currentUserId.toString());
  const [category, setCategory] = useState("general");
  const [splitType, setSplitType] = useState("equal");
  const [notes, setNotes] = useState("");
  const [allocationChanged, setAllocationChanged] = useState(false);
  const [loading, setLoading] = useState(false);
  const { toast } = useToast();

  const [selectedMembers, setSelectedMembers] = useState<number[]>(members.map(m => m.id));
  const [exactAmounts, setExactAmounts] = useState<Record<number, string>>({});
  const [percentages, setPercentages] = useState<Record<number, string>>({});

  useEffect(() => {
    if (open && expense) {
      setAllocationChanged(false);
      setDescription(expense.description);
      setAmount(expense.amount.toFixed(2));
      setPaidById(expense.paidById.toString());
      setCategory(expense.category);
      setSplitType(expense.splitType);
      setNotes(expense.notes ?? "");

      const activeIds = new Set(members.map(m => m.id));
      const currentSplits = expense.splits.filter(s => activeIds.has(s.userId));
      if (expense.splitType === "equal") {
        setSelectedMembers(currentSplits.map(s => s.userId));
        setExactAmounts({});
        setPercentages({});
      } else if (expense.splitType === "exact") {
        setSelectedMembers(currentSplits.map(s => s.userId));
        const ea: Record<number, string> = {};
        currentSplits.forEach(s => { ea[s.userId] = s.amount.toFixed(2); });
        setExactAmounts(ea);
        setPercentages({});
      } else if (expense.splitType === "percentage") {
        setSelectedMembers(currentSplits.map(s => s.userId));
        const pct: Record<number, string> = {};
        const weights = expense.splits.map(s => Math.max(0, Math.round(s.amount * 100)));
        if (weights.some(w => w > 0)) {
          const basisPoints = allocate(10000, weights);
          expense.splits.forEach((s, i) => {
            if (activeIds.has(s.userId)) pct[s.userId] = String(basisPoints[i] / 100);
          });
        }
        setExactAmounts({});
        setPercentages(pct);
      }
    }
  }, [open, expense]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!expense) return;
    let splits;
    try {
      if (allocationChanged && !members.some(m => m.id === Number(paidById))) {
        throw new Error("Choose a current group member as the payer.");
      }
      splits = allocationChanged
        ? formSplits(amount, splitType, selectedMembers, exactAmounts, percentages)
        : expense.splits.map(s => ({ userId: s.userId, amount: s.amount }));
    } catch (err) {
      toast({ title: "Invalid split", description: err instanceof Error ? err.message : "Check the split.", variant: "destructive" });
      return;
    }
    setLoading(true);
    try {
      await apiRequest("PATCH", `/api/expenses/${expense.id}`, {
        description,
        amount: allocationChanged ? parseFloat(amount) : expense.amount,
        paidById: parseInt(paidById),
        category,
        splitType,
        splits,
        metadataOnly: !allocationChanged,
        notes: notes || undefined,
      });
      queryClient.invalidateQueries({ queryKey: ["/api/groups", expense.groupId, "expenses"] });
      queryClient.invalidateQueries({ queryKey: ["/api/groups", expense.groupId, "balances"] });
      queryClient.invalidateQueries({ queryKey: ["/api/groups", expense.groupId, "debts"] });
      queryClient.invalidateQueries({ queryKey: ["/api/groups", expense.groupId, "audit"] });
      queryClient.invalidateQueries({ queryKey: ["/api/user/balance"] });
      queryClient.invalidateQueries({ queryKey: ["/api/activity"] });
      toast({ title: "Expense updated", description: `$${parseFloat(amount).toFixed(2)} for ${description}` });
      onOpenChange(false);
    } catch (err: any) {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    } finally {
      setLoading(false);
    }
  }

  const totalAmount = parseFloat(amount) || 0;
  const exactSum = Object.values(exactAmounts).reduce((s, v) => s + (parseFloat(v) || 0), 0);
  const pctSum = Object.values(percentages).reduce((s, v) => s + (parseFloat(v) || 0), 0);

  const formerPayer = expense && !members.some(m => m.id === expense.paidById);
  const hasFormerMembers = formerPayer || expense?.splits.some(s => !members.some(m => m.id === s.userId));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Edit Expense</DialogTitle>
          <DialogDescription>Update the details of this expense.</DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          {hasFormerMembers && (
            <p className="text-sm text-muted-foreground">
              This expense includes a former member. Editing its description, category, or notes keeps every original share.
              To change the amount, payer, or split, assign the full expense to current members.
            </p>
          )}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-2 col-span-2">
              <Label htmlFor="edit-exp-desc">Description</Label>
              <Input id="edit-exp-desc" data-testid="input-edit-expense-desc" placeholder="e.g. Dinner at the beach" value={description} onChange={e => setDescription(e.target.value)} required />
            </div>
            <div className="space-y-2">
              <Label htmlFor="edit-exp-amount">Amount ($)</Label>
              <Input id="edit-exp-amount" data-testid="input-edit-expense-amount" type="number" step="0.01" min="0.01" placeholder="0.00" value={amount} onChange={e => { setAllocationChanged(true); setAmount(e.target.value); }} required />
            </div>
            <div className="space-y-2">
              <Label>Paid by</Label>
              <Select value={paidById} onValueChange={value => { setAllocationChanged(true); setPaidById(value); }}>
                <SelectTrigger data-testid="select-edit-paid-by">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {formerPayer && expense && (
                    <SelectItem disabled value={String(expense.paidById)}>Former member</SelectItem>
                  )}
                  {members.map(m => (
                    <SelectItem key={m.id} value={m.id.toString()}>{m.displayName}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-2">
            <Label>Category</Label>
            <Select value={category} onValueChange={setCategory}>
              <SelectTrigger data-testid="select-edit-category">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="food">Food</SelectItem>
                <SelectItem value="transport">Transport</SelectItem>
                <SelectItem value="stay">Stay</SelectItem>
                <SelectItem value="drinks">Drinks</SelectItem>
                <SelectItem value="activities">Activities</SelectItem>
                <SelectItem value="shopping">Shopping</SelectItem>
                <SelectItem value="general">General</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-3">
            <Label>Split Method</Label>
            <Tabs value={splitType} onValueChange={value => { setAllocationChanged(true); setSplitType(value); }}>
              <TabsList className="w-full">
                <TabsTrigger value="equal" className="flex-1" data-testid="tab-edit-split-equal">Equal</TabsTrigger>
                <TabsTrigger value="exact" className="flex-1" data-testid="tab-edit-split-exact">Exact</TabsTrigger>
                <TabsTrigger value="percentage" className="flex-1" data-testid="tab-edit-split-pct">Percentage</TabsTrigger>
              </TabsList>

              <TabsContent value="equal" className="mt-3">
                <p className="text-xs text-muted-foreground mb-2">
                  Split equally among selected members
                  {selectedMembers.length > 0 && totalAmount > 0 && (
                    <> &mdash; ${(totalAmount / selectedMembers.length).toFixed(2)}/person</>
                  )}
                </p>
                <div className="space-y-2">
                  {members.map(m => (
                    <label key={m.id} className="flex items-center gap-3 p-2 rounded-lg hover:bg-muted/50 cursor-pointer">
                      <Checkbox
                        checked={selectedMembers.includes(m.id)}
                        onCheckedChange={checked => {
                          setAllocationChanged(true);
                          setSelectedMembers(prev => checked ? [...prev, m.id] : prev.filter(id => id !== m.id));
                        }}
                        data-testid={`checkbox-edit-member-${m.id}`}
                      />
                      <UserAvatar name={m.displayName} color={m.avatarColor} size="sm" />
                      <span className="text-sm font-medium">{m.displayName}</span>
                    </label>
                  ))}
                </div>
              </TabsContent>

              <TabsContent value="exact" className="mt-3">
                <p className="text-xs text-muted-foreground mb-2">
                  Enter exact amounts &mdash; Remaining: <span className={Math.round(exactSum * 100) === Math.round(totalAmount * 100) ? "text-emerald-600 dark:text-emerald-400 font-medium" : "text-red-500 font-medium"}>
                    ${(totalAmount - exactSum).toFixed(2)}
                  </span>
                </p>
                <div className="space-y-2">
                  {members.map(m => (
                    <div key={m.id} className="flex items-center gap-3">
                      <UserAvatar name={m.displayName} color={m.avatarColor} size="sm" />
                      <span className="text-sm font-medium flex-1">{m.displayName}</span>
                      <Input
                        type="number"
                        step="0.01"
                        min="0"
                        className="w-24 text-right"
                        placeholder="0.00"
                        value={exactAmounts[m.id] || ""}
                        onChange={e => { setAllocationChanged(true); setExactAmounts(prev => ({ ...prev, [m.id]: e.target.value })); }}
                        data-testid={`input-edit-exact-${m.id}`}
                      />
                    </div>
                  ))}
                </div>
              </TabsContent>

              <TabsContent value="percentage" className="mt-3">
                <p className="text-xs text-muted-foreground mb-2">
                  Enter percentages &mdash; Total: <span className={Math.round(pctSum * 100) === 10000 ? "text-emerald-600 dark:text-emerald-400 font-medium" : "text-red-500 font-medium"}>
                    {Number(pctSum.toFixed(2))}%
                  </span>
                </p>
                <div className="space-y-2">
                  {members.map(m => (
                    <div key={m.id} className="flex items-center gap-3">
                      <UserAvatar name={m.displayName} color={m.avatarColor} size="sm" />
                      <span className="text-sm font-medium flex-1">{m.displayName}</span>
                      <div className="flex items-center gap-1">
                        <Input
                          type="number"
                          step="0.01"
                          min="0"
                          max="100"
                          className="w-20 text-right"
                          placeholder="0"
                          value={percentages[m.id] || ""}
                          onChange={e => { setAllocationChanged(true); setPercentages(prev => ({ ...prev, [m.id]: e.target.value })); }}
                          data-testid={`input-edit-pct-${m.id}`}
                        />
                        <span className="text-sm text-muted-foreground">%</span>
                      </div>
                    </div>
                  ))}
                </div>
              </TabsContent>
            </Tabs>
          </div>

          <div className="space-y-2">
            <Label htmlFor="edit-exp-notes">Notes (optional)</Label>
            <Textarea id="edit-exp-notes" data-testid="input-edit-expense-notes" placeholder="Any additional notes..." value={notes} onChange={e => setNotes(e.target.value)} className="resize-none" rows={2} />
          </div>

          <Button type="submit" className="w-full" disabled={loading} data-testid="button-confirm-edit-expense">
            {loading ? "Saving..." : `Save $${totalAmount.toFixed(2)} Expense`}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
