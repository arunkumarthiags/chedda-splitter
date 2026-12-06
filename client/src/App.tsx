import { Switch, Route, Router } from "wouter";
import { useHashLocation } from "wouter/use-hash-location";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AuthProvider, useAuth } from "@/lib/auth";
import NotFound from "@/pages/not-found";
import AuthPage from "@/pages/auth";
import Dashboard from "@/pages/dashboard";
import GroupPage from "@/pages/group";
import { Skeleton } from "@/components/ui/skeleton";
import { useState } from "react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { ArrowRight } from "lucide-react";

function parseHashParams(hash: string): URLSearchParams {
  return new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
}

function ResetPasswordPage({ code }: { code: string }) {
  const { resetPassword } = useAuth();
  const { toast } = useToast();
  const [email, setEmail] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (newPassword !== confirmPassword) {
      toast({ title: "Error", description: "Passwords do not match", variant: "destructive" });
      return;
    }
    setLoading(true);
    try {
      await resetPassword(email, code, newPassword);
      setDone(true);
      // Clear the one-time code so the user can navigate normally
      window.history.replaceState(null, "", window.location.pathname);
    } catch (err: any) {
      toast({
        title: "Error",
        description: err.message || "Failed to reset password",
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  }

  if (done) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6 bg-background">
        <Card className="w-full max-w-md text-center">
          <CardHeader>
            <CardTitle>Password updated</CardTitle>
            <CardDescription>Your password has been reset. You can now sign in with your new password.</CardDescription>
          </CardHeader>
          <CardContent>
            <Button className="w-full" onClick={() => window.location.replace("/")}>
              Go to sign in
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex items-center justify-center p-6 bg-background">
      <Card className="w-full max-w-md">
        <CardHeader className="text-center">
          <CardTitle>Set new password</CardTitle>
          <CardDescription>Choose a new password for your account.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="recoveryEmail">Account email</Label>
              <Input id="recoveryEmail" type="email" autoComplete="email" required
                value={email} onChange={e => setEmail(e.target.value)} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="newPassword">New password</Label>
              <Input
                id="newPassword"
                type="password"
                placeholder="At least 8 characters"
                value={newPassword}
                onChange={e => setNewPassword(e.target.value)}
                required
                minLength={8}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="confirmPassword">Confirm password</Label>
              <Input
                id="confirmPassword"
                type="password"
                placeholder="Repeat your new password"
                value={confirmPassword}
                onChange={e => setConfirmPassword(e.target.value)}
                required
                minLength={8}
              />
            </div>
            <Button type="submit" className="w-full gap-2" disabled={loading}>
              {loading ? "Updating..." : "Update password"}
              {!loading && <ArrowRight className="w-4 h-4" />}
            </Button>
          </form>
          <a className="block mt-4 text-center text-sm underline" href="?forgot=1">Request a fresh reset link</a>
        </CardContent>
      </Card>
    </div>
  );
}

function EmailLinkPage({ code }: { code: string }) {
  const [purpose, setPurpose] = useState<"signup" | "recovery" | null>(null);
  if (purpose === "signup") return <AuthPage startSignup signupCode={code} />;
  if (purpose === "recovery") return <ResetPasswordPage code={code} />;
  return (
    <main className="min-h-screen flex items-center justify-center p-6 bg-background">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>Continue with your email link</CardTitle>
          <CardDescription>Choose what you requested from CheddaSplit.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3">
          <Button onClick={() => setPurpose("signup")}>Finish creating my account</Button>
          <Button variant="outline" onClick={() => setPurpose("recovery")}>Reset my password</Button>
        </CardContent>
      </Card>
    </main>
  );
}

function AppContent() {
  const { user, isLoading } = useAuth();

  const query = new URLSearchParams(window.location.search);
  const code = query.get("code");
  if (query.get("signup") === "1") return <AuthPage startSignup signupCode={code ?? undefined} />;
  if (code) return <EmailLinkPage code={code} />;

  // Supabase links issued before the PKCE rollout carry an implicit session.
  // Offer a new email instead of accepting that session as recovery proof.
  const hash = parseHashParams(window.location.hash);
  if (hash.get("type") === "recovery" || hash.has("error_code") || query.has("error_code") || query.get("forgot") === "1") {
    return <AuthPage startRecovery />;
  }

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <div className="text-center space-y-3">
          <div className="flex items-center justify-center gap-2 mb-4">
            <svg viewBox="0 0 32 32" className="w-8 h-8 text-primary animate-pulse" fill="none">
              <rect width="32" height="32" rx="8" fill="currentColor" fillOpacity="0.15" />
              <path d="M10 11h12M10 16h8M10 21h10" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
              <circle cx="24" cy="21" r="3" fill="currentColor" />
            </svg>
            <span className="font-bold text-lg">CheddaSplit</span>
          </div>
          <Skeleton className="h-4 w-32 mx-auto" />
        </div>
      </div>
    );
  }

  if (!user) {
    return <AuthPage />;
  }

  return (
    <Router hook={useHashLocation}>
      <Switch>
        <Route path="/" component={Dashboard} />
        <Route path="/group/:id" component={GroupPage} />
        <Route component={NotFound} />
      </Switch>
    </Router>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <Toaster />
        <AuthProvider>
          <AppContent />
        </AuthProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
