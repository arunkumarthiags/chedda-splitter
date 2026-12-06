import { Switch, Route, Router } from "wouter";
import { useHashLocation } from "wouter/use-hash-location";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AuthProvider, useAuth } from "@/lib/auth";
import NotFound from "@/pages/not-found";
import AuthPage from "@/pages/auth";
import UnavailableView from "@/components/UnavailableView";
import { Skeleton } from "@/components/ui/skeleton";
import { lazy, Suspense, useEffect, useState } from "react";
import { AuthHeading, AuthLayout } from "@/components/AuthLayout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { ArrowRight } from "lucide-react";

const loadDashboard = () => import("@/pages/dashboard");
const loadGroup = () => import("@/pages/group");
const Dashboard = lazy(() => loadDashboard().catch(() => ({ default: UnavailableView })));
const GroupPage = lazy(() => loadGroup().catch(() => ({ default: UnavailableView })));

function warmSignedInRoute() {
  const load = window.location.hash.startsWith("#/group/") ? loadGroup : loadDashboard;
  // Overlap code download with account verification. The route handles load failures.
  void load().catch(() => {});
}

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
      <AuthLayout>
        <AuthHeading title="Password updated">You can now sign in with your new password.</AuthHeading>
        <Button className="auth-primary" onClick={() => window.location.replace("/")}>Go to sign in</Button>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout>
      <AuthHeading title="Set new password">Choose a new password for your account.</AuthHeading>
      <form onSubmit={handleSubmit}>
        <div className="auth-field">
          <Label htmlFor="recoveryEmail">Account email</Label>
          <Input id="recoveryEmail" type="email" autoComplete="email" required
            value={email} onChange={e => setEmail(e.target.value)} />
        </div>
        <div className="auth-field">
          <Label htmlFor="newPassword">New password</Label>
          <Input
            id="newPassword"
            type="password"
            autoComplete="new-password"
            placeholder="At least 8 characters"
            value={newPassword}
            onChange={e => setNewPassword(e.target.value)}
            required
            minLength={8}
          />
        </div>
        <div className="auth-field">
          <Label htmlFor="confirmPassword">Confirm password</Label>
          <Input
            id="confirmPassword"
            type="password"
            autoComplete="new-password"
            placeholder="Repeat your new password"
            value={confirmPassword}
            onChange={e => setConfirmPassword(e.target.value)}
            required
            minLength={8}
          />
        </div>
        <Button type="submit" className="auth-primary" disabled={loading}>
          {loading ? "Updating..." : "Update password"}
          {!loading && <ArrowRight className="w-4 h-4" />}
        </Button>
      </form>
      <div className="auth-secondary">
        <a className="auth-link" href="?forgot=1">Request a fresh reset link</a>
      </div>
    </AuthLayout>
  );
}

function EmailLinkPage({ code }: { code: string }) {
  const [purpose, setPurpose] = useState<"signup" | "recovery" | null>(null);
  if (purpose === "signup") return <AuthPage startSignup signupCode={code} />;
  if (purpose === "recovery") return <ResetPasswordPage code={code} />;
  return (
    <AuthLayout>
      <AuthHeading title="Continue with your email link">Choose what you requested from CheddaSplit.</AuthHeading>
      <div className="auth-actions">
        <Button className="auth-primary" onClick={() => setPurpose("signup")}>Finish creating my account</Button>
        <Button variant="outline" onClick={() => setPurpose("recovery")}>Reset my password</Button>
      </div>
    </AuthLayout>
  );
}

function AppContent() {
  const { user, isLoading } = useAuth();
  useEffect(() => {
    if (isLoading && !window.location.search) warmSignedInRoute();
  }, [isLoading]);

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
    return <AuthPage onLoginStart={warmSignedInRoute} />;
  }

  return (
    <Suspense fallback={<p className="p-6 text-center text-muted-foreground" role="status">Loading your page…</p>}>
      <Router hook={useHashLocation}>
        <Switch>
          <Route path="/" component={Dashboard} />
          <Route path="/group/:id" component={GroupPage} />
          <Route component={NotFound} />
        </Switch>
      </Router>
    </Suspense>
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
