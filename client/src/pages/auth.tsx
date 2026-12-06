import { AuthHeading, AuthLayout } from "@/components/AuthLayout";
import { useEffect, useRef, useState } from "react";
import { useAuth } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { ArrowRight, Eye, EyeOff } from "lucide-react";

type Mode = "login" | "register" | "forgotPassword" | "forgotSent" | "signupSent" | "completeSignup";

export default function AuthPage({ startRecovery = false, startSignup = false, signupCode, onLoginStart }: { startRecovery?: boolean; startSignup?: boolean; signupCode?: string; onLoginStart?: () => void }) {
  const [mode, setMode] = useState<Mode>(signupCode ? "completeSignup" : startSignup ? "register" : startRecovery ? "forgotPassword" : "login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [loading, setLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [feedback, setFeedback] = useState("");
  const previousMode = useRef(mode);
  useEffect(() => {
    if (previousMode.current !== mode) {
      document.getElementById("auth-title")?.focus();
      previousMode.current = mode;
    }
  }, [mode]);
  const { login, register, completeSignup, forgotPassword } = useAuth();
  const { toast } = useToast();

  useEffect(() => {
    if (startRecovery) window.history.replaceState(null, "", window.location.pathname + "?forgot=1");
  }, [startRecovery]);

  function returnToLogin() {
    if (startRecovery || startSignup || signupCode) {
      window.location.replace(window.location.pathname);
      return;
    }
    setMode("login");
    resetFields();
  }

  function resetFields() {
    setShowPassword(false);
    setFeedback("");
    setUsername("");
    setPassword("");
    setDisplayName("");
    setEmail("");
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFeedback("");
    setLoading(true);
    try {
      if (mode === "login") {
        onLoginStart?.();
        await login(username, password);
      } else if (mode === "register") {
        await register(email);
        setMode("signupSent");
      } else if (mode === "completeSignup" && signupCode) {
        await completeSignup(username, password, displayName, email, signupCode);
        window.history.replaceState(null, "", window.location.pathname);
        setPassword("");
        setShowPassword(false);
        setMode("login");
        toast({ title: "Account created", description: "Sign in with your username and password." });
      } else if (mode === "forgotPassword") {
        await forgotPassword(email);
        setMode("forgotSent");
      }
    } catch (err) {
      setFeedback(err instanceof Error ? err.message.replace(/^\d+:\s*/, "") : "Please try again.");
    } finally {
      setLoading(false);
    }
  }

  async function resendSignup() {
    setFeedback("");
    setLoading(true);
    try {
      await register(email);
      toast({ title: "Check your inbox" });
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "Try again shortly.");
    } finally {
      setLoading(false);
    }
  }

  const isLogin = mode === "login";
  const completing = mode === "completeSignup";
  const sent = mode === "signupSent" || mode === "forgotSent";
  const titles: Record<Mode, string> = {
    login: "Welcome back.", register: "Create an account", completeSignup: "Finish signing up",
    forgotPassword: "Reset your password", signupSent: "Check your email", forgotSent: "Check your email",
  };
  const descriptions = {
    login: "Sign in to split expenses and settle up with friends.",
    register: "We’ll email you a link to choose your username and password.",
    completeSignup: "Enter the email that received your link and choose your account details.",
    forgotPassword: "Enter your account email and we’ll send you a reset link.",
    signupSent: "If this address is new, open the signup link. If you already have an account, sign in or reset your password.",
    forgotSent: <>If an account exists for <strong>{email}</strong>, a password reset link has been sent.</>,
  };
  const submitText = isLogin ? "Sign in" : completing ? "Create account" :
    mode === "register" ? "Email me a signup link" : "Send reset link";

  return (
    <AuthLayout>
      <AuthHeading title={titles[mode]}>{descriptions[mode]}</AuthHeading>
      {!sent && (
        <form onSubmit={handleSubmit} aria-busy={loading}>
          {completing && (
            <div className="auth-field">
              <Label htmlFor="displayName">Display name</Label>
              <Input id="displayName" data-testid="input-display-name" autoComplete="name" required
                value={displayName} onChange={e => setDisplayName(e.target.value)} />
            </div>
          )}
          {(isLogin || completing) && (
            <div className="auth-field">
              <Label htmlFor="username">Username</Label>
              <Input id="username" data-testid="input-username" autoComplete="username" autoCapitalize="none"
                autoCorrect="off" spellCheck={false} placeholder={isLogin ? "Your username" : "Choose a username"}
                required value={username} onChange={e => setUsername(e.target.value)} />
            </div>
          )}
          {!isLogin && (
            <div className="auth-field">
              <Label htmlFor="email">Email</Label>
              <Input id="email" data-testid="input-email" type="email" autoComplete="email"
                autoCapitalize="none" spellCheck={false} placeholder="you@example.com" required
                value={email} onChange={e => setEmail(e.target.value)} />
            </div>
          )}
          {(isLogin || completing) && (
            <div className="auth-field">
              <div className="auth-field-heading">
                <Label htmlFor="password">Password</Label>
                {isLogin && (
                  <button type="button" className="auth-link" disabled={loading}
                    onClick={() => { resetFields(); setMode("forgotPassword"); }}>Forgot password?</button>
                )}
              </div>
              <div className="auth-password">
                <Input id="password" data-testid="input-password" type={showPassword ? "text" : "password"}
                  autoComplete={isLogin ? "current-password" : "new-password"} autoCapitalize="none" spellCheck={false}
                  placeholder={completing ? "At least 8 characters" : "Your password"} required
                  value={password} onChange={e => setPassword(e.target.value)} />
                <button type="button" aria-label={showPassword ? "Hide password" : "Show password"}
                  onClick={() => setShowPassword(!showPassword)}>
                  {showPassword ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                </button>
              </div>
            </div>
          )}
          {feedback && <p className="auth-feedback" role="alert">{feedback}</p>}
          <Button type="submit" className="auth-primary" disabled={loading} data-testid="button-submit-auth">
            {loading ? "Please wait…" : submitText}<ArrowRight aria-hidden="true" />
          </Button>
        </form>
      )}
      {mode === "signupSent" && (
        <div className="auth-actions">
          {feedback && <p className="auth-feedback" role="alert">{feedback}</p>}
          <Button type="button" className="auth-primary" disabled={loading} onClick={resendSignup}>
            {loading ? "Sending…" : "Resend signup link"}
          </Button>
        </div>
      )}
      <div className="auth-secondary">
        {isLogin ? "New to CheddaSplit? " : completing ? "Already have an account? " : null}
        <button type="button" className="auth-link" data-testid="button-toggle-auth" disabled={loading}
          onClick={() => { if (isLogin) { resetFields(); setMode("register"); } else returnToLogin(); }}>
          {isLogin ? "Create an account" : completing ? "Sign in" : "Back to sign in"}
        </button>
      </div>
    </AuthLayout>
  );
}
