import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { User } from "@supabase/supabase-js";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { supabase } from "@/integrations/supabase/client";
import { getOrCreateGuestUser } from "@/lib/guest-session";

interface AuthValue {
  user: User | null;
  loading: boolean;
  sessionError: boolean;
  retryGuestSession: () => void;
}

const AuthContext = createContext<AuthValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [sessionError, setSessionError] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    let active = true;
    const { data: listener } = supabase.auth.onAuthStateChange((event, session) => {
      if (event !== "SIGNED_IN" && event !== "SIGNED_OUT" && event !== "USER_UPDATED") return;
      const nextUser = session?.user ?? null;
      setUser((currentUser) => currentUser?.id === nextUser?.id ? currentUser : nextUser);
      setSessionError(false);
      queryClient.clear();
      void router.invalidate();
      if (event !== "SIGNED_OUT") void queryClient.invalidateQueries();
      setLoading(false);
      if (event === "SIGNED_OUT") setRetryCount((count) => count + 1);
    });

    async function initializeGuestSession() {
      setLoading(true);
      setSessionError(false);
      try {
        const currentUser = await getOrCreateGuestUser(supabase.auth);
        if (active) setUser(currentUser);
      } catch (error) {
        console.error("[auth] guest session initialization failed", error);
        if (active) {
          setUser(null);
          setSessionError(true);
        }
      } finally {
        if (active) setLoading(false);
      }
    }

    void initializeGuestSession();

    return () => {
      active = false;
      listener.subscription.unsubscribe();
    };
  }, [queryClient, retryCount, router]);

  function retryGuestSession() {
    setRetryCount((count) => count + 1);
  }

  return (
    <AuthContext.Provider value={{ user, loading, sessionError, retryGuestSession }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth must be used inside AuthProvider");
  return value;
}