import { createContext, useContext } from "react";

export interface AuthCtx {
  user: { id: number; username: string; isAdmin: boolean; knowledgeEnabled?: boolean } | null;
  login: (username: string, password: string) => Promise<void>;
  register: (username: string, password: string) => Promise<"pending" | "active">;
  logout: () => void;
}

export const AuthContext = createContext<AuthCtx>({} as AuthCtx);
export const useAuth = () => useContext(AuthContext);
