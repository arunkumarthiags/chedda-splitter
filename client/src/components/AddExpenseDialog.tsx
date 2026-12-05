import { formSplits } from "@shared/ledger";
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

type Props = {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  groupId: number;
  members: Member[];
  currentUserId: number;
};

export function AddExpenseDialog({ open, onOpenChange, groupId, members, currentUserId }: Props) {
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState("");
  const [paidById, setPaidById] = useState(currentUserId.toString());
  const [category, setCategory] = useState("general");
  const [splitType, setSplitType] = useState("equal");
  const [notes, setNotes] = useState("");
  const [loading, setLoading] = useState(false);
  const { toast } = useToast();

  // Track selected members for equal split
  const [selectedMembers, setSelectedMembers] = useState<number[]>(members.map(m => m.id));
  // Track exact amounts per member
  const [exactAmounts, setExactAmounts] = useState<Record<number, string>>({});
  // Track percentages per member
  const [percentages, setPercentages] = useState<Record<number, string>>({});

  useEffect(() => {
    if (open) {
      setDescription("");
      setAmount("");
      setPaidById(currentUserId.toString());
      setCategory("general");
      setSplitType("equal");
      setNotes("");
      setSelectedMembers(members.map(m => m.id));
      setExactAmounts({});
      setPercentages({});
    }
  }, [open, members, currentUserId]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    let splits;
    try {
      splits = formSplits(amount, splitType, selectedMembers, exactAmounts, percentages);
    } catch (err) {
      toast({ title: "Invalid split", description: err instanceof Error ? err.message : "Check the split.", variant: "destructive" });
      return;
    }
    setLoading(true);
    try {
      await apiRequest("POST", `/api/groups/${groupId}/expenses`, {
        description,
        amount: parseFloat(amount),
        paidById: parseInt(paidById),
        category,
        splitType,
        splits,
        notes: notes || undefined,
      });
      queryClient.invalidateQueries({ queryKey: ["/api/groups", groupId, "expenses"] });
      queryClient.invalidateQueries({ queryKey: ["/api/groups", groupId, "audit"] });
      queryClient.invalidateQueries({ queryKey: ["/api/groups", groupId, "balances"] });
      queryClient.invalidateQueries({ queryKey: ["/api/groups", groupId, "debts"] });
      queryClient.invalidateQueries({ queryKey: ["/api/user/balance"] });
      queryClient.invalidateQueries({ queryKey: ["/api/activity"] });
      toast({ title: "Expense added", description: `$${parseFloat(amount).toFixed(2)} for ${description}` });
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

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Add Expense</DialogTitle>
          <DialogDescription>Record a shared expense for this group.</DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-2 col-span-2">
              <Label htmlFor="exp-desc">Description</Label>
              <Input id="exp-desc" data-testid="input-expense-desc" placeholder="e.g. Dinner at the beach" value={description} onChange={e => setDescription(e.target.value)} required />
            </div>
            <div className="space-y-2">
              <Label htmlFor="exp-amount">Amount ($)</Label>
              <Input id="exp-amount" data-testid="input-expense-amount" type="number" step="0.01" min="0.01" placeholder="0.00" value={amount} onChange={e => setAmount(e.target.value)} required />
            </div>
            <div className="space-y-2">
              <Label>Paid by</Label>
              <Select value={paidById} onValueChange={setPaidById}>
                <SelectTrigger data-testid="select-paid-by">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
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
              <SelectTrigger data-testid="select-category">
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

          {/* Split type */}
          <div className="space-y-3">
            <Label>Split Method</Label>
            <Tabs value={splitType} onValueChange={setSplitType}>
              <TabsList className="w-full">
                <TabsTrigger value="equal" className="flex-1" data-testid="tab-split-equal">Equal</TabsTrigger>
                <TabsTrigger value="exact" className="flex-1" data-testid="tab-split-exact">Exact</TabsTrigger>
                <TabsTrigger value="percentage" className="flex-1" data-testid="tab-split-pct">Percentage</TabsTrigger>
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
                          setSelectedMembers(prev => checked ? [...prev, m.id] : prev.filter(id => id !== m.id));
                        }}
                        data-testid={`checkbox-member-${m.id}`}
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
                        onChange={e => setExactAmounts(prev => ({ ...prev, [m.id]: e.target.value }))}
                        data-testid={`input-exact-${m.id}`}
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
                          onChange={e => setPercentages(prev => ({ ...prev, [m.id]: e.target.value }))}
                          data-testid={`input-pct-${m.id}`}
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
            <Label htmlFor="exp-notes">Notes (optional)</Label>
            <Textarea id="exp-notes" data-testid="input-expense-notes" placeholder="Any additional notes..." value={notes} onChange={e => setNotes(e.target.value)} className="resize-none" rows={2} />
          </div>

          <Button type="submit" className="w-full" disabled={loading} data-testid="button-confirm-expense">
            {loading ? "Adding..." : `Add $${totalAmount.toFixed(2)} Expense`}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
