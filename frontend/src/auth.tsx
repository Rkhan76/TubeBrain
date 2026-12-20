import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";

import {
  clearSession,
  getStoredUser,
  login as apiLogin,
  refreshUser,
  register as apiRegister,
  setUnauthorizedHandler,
  type AuthUser,
} from "./api";

type AuthState = {
  user: AuthUser | null;
  login: (email: string, password: string) => Promise<void>;
  register: (email: string, password: string) => Promise<void>;
  logout: () => void;
};

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [user, setUser] = useState<AuthUser | null>(getStoredUser);

  const logout = useCallback(() => {
    clearSession();
    // Throw away cached data, so the next person to log in never sees the previous user's videos
    queryClient.clear();
    setUser(null);
  }, [queryClient]);

  // Re-read the user (and so the role) from the server when the app opens
  useEffect(() => {
    if (getStoredUser()) refreshUser().then((fresh) => fresh && setUser(fresh)).catch(() => {});
  }, []);

  // An expired/invalid token (401 from any request) sends the user back to the login screen
  useEffect(() => {
    setUnauthorizedHandler(logout);
  }, [logout]);

  const value: AuthState = {
    user,
    logout,
    login: async (email, password) => {
      queryClient.clear();
      setUser(await apiLogin(email, password));
    },
    register: async (email, password) => {
      queryClient.clear();
      setUser(await apiRegister(email, password));
    },
  };
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside <AuthProvider>");
  return ctx;
}
