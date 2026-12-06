import { createContext, useContext, useState, useCallback, useEffect } from "react";
import { apiRequest } from "./queryClient";
import { queryClient } from "./queryClient";

const TOKEN_KEY = "splittrip_token";

function mayHaveSession() {
  try {
    if (localStorage.getItem(TOKEN_KEY)) return true;
  } catch { /* Cookies can still work when storage is unavailable. */ }
  try {
    // The server requires the companion cookie before accepting a browser session.
    return document.cookie.split(";").some(part => /^(?:__Host-)?chedda_presence=.+/.test(part.trim()));
  } catch {
    return true;
  }
}

function clearLegacyToken() {
  try { localStorage.removeItem(TOKEN_KEY); } catch { /* Storage can be disabled. */ }
}

type User = {
  id: number;
  username: string;
  displayName: string;
  email?: string;
  avatarColor: string;
};

type AuthContextType = {
  user: User | null;
  isLoading: boolean;
  login: (username: string, password: string) => Promise<void>;
  register: (email: string) => Promise<void>;
  completeSignup: (username: string, password: string, displayName: string, email: string, code: string) => Promise<void>;
  logout: () => Promise<void>;
  forgotPassword: (email: string) => Promise<string>;
  resetPassword: (email: string, code: string, newPassword: string) => Promise<void>;
};

const AuthContext = createContext<AuthContextType | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [restoreOnMount] = useState(mayHaveSession);
  const [isLoading, setIsLoading] = useState(restoreOnMount);

  useEffect(() => {
    let live = true;
    if (restoreOnMount) {
      let legacy: string | null = null;
      try { legacy = localStorage.getItem(TOKEN_KEY); } catch { /* Cookie-only login still works. */ }
      const request = legacy
        ? apiRequest("POST", "/api/auth/browser-session", undefined, { authorization: "Bearer " + legacy })
        : apiRequest("GET", "/api/auth/me");
      request.then(async res => {
        const profile = await res.json();
        if (legacy) clearLegacyToken();
        if (live) setUser(profile);
      }).catch((err: Error) => {
        if (err.message.startsWith("401:")) clearLegacyToken();
        if (live) setUser(null);
      }).finally(() => { if (live) setIsLoading(false); });
    }

    function handleSignOut(event: StorageEvent) {
      if (event.key === "chedda_signed_out") {
        live = false;
        queryClient.clear();
        setUser(null);
        setIsLoading(false);
      }
    }
    window.addEventListener("storage", handleSignOut);
    return () => { live = false; window.removeEventListener("storage", handleSignOut); };
  }, [restoreOnMount]);

  const login = useCallback(async (username: string, password: string) => {
    const res = await apiRequest("POST", "/api/auth/login", { username, password });
    clearLegacyToken();
    queryClient.clear();
    setUser(await res.json());
  }, []);

  const register = useCallback(async (email: string) => {
    await apiRequest("POST", "/api/auth/register", { email });
  }, []);

  const completeSignup = useCallback(async (username: string, password: string, displayName: string, email: string, code: string) => {
    await apiRequest("POST", "/api/auth/complete-signup", { username, password, displayName, email, code });
  }, []);

  const logout = useCallback(async () => {
    try {
      await apiRequest("POST", "/api/auth/logout", undefined, { signal: AbortSignal.timeout(3000) });
    } catch {
      // The local session must be unusable even if the sign-out request cannot reach the server.
    } finally {
      document.cookie = "__Host-chedda_presence=; Path=/; Max-Age=0; SameSite=Strict; Secure";
      document.cookie = "chedda_presence=; Path=/; Max-Age=0; SameSite=Strict";
      clearLegacyToken();
      queryClient.clear();
      setUser(null);
      try { localStorage.setItem("chedda_signed_out", String(Date.now())); } catch { /* Optional cross-tab notification. */ }
    }
  }, []);

  const forgotPassword = useCallback(async (email: string): Promise<string> => {
    const res = await apiRequest("POST", "/api/auth/forgot-password", { email });
    const data = await res.json();
    return data.message;
  }, []);

  const resetPassword = useCallback(async (email: string, code: string, newPassword: string): Promise<void> => {
    const res = await apiRequest("POST", "/api/auth/reset-password", { email, code, newPassword });
    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.message || "Failed to reset password");
    }
  }, []);

  return (
    <AuthContext.Provider value={{ user, isLoading, login, register, completeSignup, logout, forgotPassword, resetPassword }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
