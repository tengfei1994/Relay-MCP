import { Routes, Route, Navigate, useLocation } from "react-router-dom";
import { useState, useEffect, createContext, useContext, lazy } from "react";
import { api } from "./api/client";
import LoginPage from "./pages/Login";
import LandingPage from "./pages/Landing";
import AccountPage from "./pages/Account";
import ProjectsPage from "./pages/Projects";
import ServersPage from "./pages/Servers";
import TokensPage from "./pages/Tokens";
import KnowledgeOverview from "./pages/KnowledgeOverview";
import ToolsPage from "./pages/Tools";
import ActivityPage from "./pages/Activity";
import WorkspaceOverview from "./pages/WorkspaceOverview";
import AdminOverview from "./pages/AdminOverview";

import { legacyConsolePath, returnPath } from "./lib/consoleRoute";
import { AppShell } from "./components/shell/AppShell";

const KnowledgeProduct = lazy(() => import("./pages/KnowledgeProduct"));
const KnowledgeProject = lazy(() => import("./pages/KnowledgeProject"));
const KnowledgeOperations = lazy(() => import("./pages/KnowledgeOperations"));
const KnowledgeWikiGeneration = lazy(() => import("./pages/KnowledgeWikiGeneration"));
const KnowledgeSource = lazy(() => import("./pages/KnowledgeSource"));
const KnowledgeIntegrated = lazy(() => import("./pages/KnowledgeIntegrated"));
const KnowledgeWiki = lazy(() => import("./pages/KnowledgeWiki"));
const KnowledgeMemory = lazy(() => import("./pages/KnowledgeMemory"));

function LegacyConsoleRoute({ page }: { page: "jobs" | "instances" }) {
  const { search, hash } = useLocation();
  return <Navigate replace to={legacyConsolePath(page, search, hash)} />;
}

interface AuthCtx {
  user: { id: number; username: string; isAdmin: boolean; knowledgeEnabled?: boolean } | null;
  login: (username: string, password: string) => Promise<void>;
  register: (username: string, password: string) => Promise<"pending" | "active">;
  logout: () => void;
}

export const AuthContext = createContext<AuthCtx>({} as AuthCtx);
export const useAuth = () => useContext(AuthContext);

export default function App() {
  const location = useLocation();
  const [user, setUser] = useState<{ id: number; username: string; isAdmin: boolean; knowledgeEnabled?: boolean } | null>(null);
  const [loading, setLoading] = useState(true);

  const [verificationFailed, setVerificationFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    const token = localStorage.getItem("token");
    if (!token) {
      setLoading(false);
      return;
    }
    api.me()
      .then(({ user }) => {
        if (active && token === localStorage.getItem("token")) setUser(user);
      })
      .catch(() => {
        // The API client clears the session on 401 only.
        if (active && localStorage.getItem("token")) setVerificationFailed(true);
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [attempt]);

  useEffect(() => {
    if (location.pathname === "/") document.title = "Relay MCP — Connect your agent. Keep the context.";
    if (location.pathname === "/login" || location.pathname === "/apply")
      document.title = (location.pathname === "/login" ? "Sign in" : "Request access") + " · Relay MCP";
  }, [location.pathname]);

  useEffect(() => {
    const expireSession = () => setUser(null);
    window.addEventListener("relay-session-expired", expireSession);
    return () => window.removeEventListener("relay-session-expired", expireSession);
  }, []);

  const login = async (username: string, password: string) => {
    const r = await api.login(username, password);
    localStorage.setItem("token", r.token);
    setUser(r.user);
  };

  const register = async (username: string, password: string) => {
    const r = await api.register(username, password);
    if (r.status === "active" && r.token && r.user) {
      localStorage.setItem("token", r.token);
      setUser(r.user);
    }
    return r.status;
  };

  const logout = () => {
    localStorage.removeItem("token");
    setUser(null);
  };

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <div className="text-muted" role="status">Loading…</div>
      </div>
    );
  }

  if (verificationFailed) return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 p-6 text-center">
      <h1 className="text-2xl font-semibold">We couldn’t verify your session</h1>
      <p role="alert" className="text-muted">Check your connection and try again. Your session has not been cleared.</p>
      <div className="flex gap-3">
        <button className="ui-button ui-button-primary" onClick={() => {
          setVerificationFailed(false); setLoading(true); setAttempt(n => n + 1);
        }}>Try again</button>
        <button className="ui-button ui-button-ghost" onClick={() => {
          logout(); setVerificationFailed(false);
        }}>Sign out</button>
      </div>
    </main>
  );

  const consoleHome = returnPath(location.state?.from, user?.isAdmin ? "/admin" : "/workspace");

  return (
    <AuthContext.Provider value={{ user, login, register, logout }}>
      <Routes>
        <Route path="/" element={<LandingPage />} />
        <Route
          path="/login"
          element={user ? <Navigate to={consoleHome} replace /> : <LoginPage />}
        />
        <Route path="/apply" element={user ? <Navigate to={consoleHome} replace /> : <LoginPage initialMode="register" />} />
        <Route
          path="/"
          element={user ? <AppShell /> : <Navigate to="/login" replace state={{ from: location.pathname + location.search + location.hash }} />}
        >
          <Route path="workspace" element={<WorkspaceOverview />} />
          <Route path="activity" element={<ActivityPage />} />
          <Route path="jobs" element={<LegacyConsoleRoute page="jobs" />} />
          <Route path="admin" element={user?.isAdmin ? <AdminOverview /> : <Navigate to="/workspace" replace />} />
          <Route path="projects" element={<ProjectsPage />} />
          <Route path="account" element={<AccountPage />} />
          <Route path="servers" element={<ServersPage />} />
          <Route path="instances" element={<LegacyConsoleRoute page="instances" />} />
          <Route path="tools" element={<ToolsPage />} />
          <Route path="knowledge" element={<KnowledgeOverview />} />
          <Route path="knowledge/integrated" element={<KnowledgeIntegrated />} />
          <Route path="knowledge/integrated/providers" element={<KnowledgeIntegrated />} />
          <Route path="knowledge/integrated/models" element={<KnowledgeIntegrated />} />
          <Route path="knowledge/integrated/engines" element={<KnowledgeIntegrated />} />
          <Route path="knowledge/integrated/gates" element={<KnowledgeIntegrated />} />
          <Route path="knowledge/wiki" element={<KnowledgeWiki />} />
          <Route path="knowledge/memory" element={<KnowledgeMemory />} />
          <Route path="knowledge/sessions" element={<KnowledgeMemory />} />
          <Route path="knowledge/candidate-insights" element={<KnowledgeMemory />} />
          <Route path="knowledge/confirmed-memory" element={<KnowledgeMemory />} />
          <Route path="knowledge/memory-submissions" element={<KnowledgeMemory />} />
          <Route path="knowledge/product-docs" element={<KnowledgeProduct />} />
          <Route path="knowledge/product-docs/topics" element={<KnowledgeProduct />} />
          <Route path="knowledge/product-docs/imports" element={user?.isAdmin ? <KnowledgeProduct /> : <Navigate to="/knowledge/product-docs" replace />} />
          <Route path="knowledge/product-docs/versions" element={<KnowledgeProduct />} />
          <Route path="knowledge/product-docs/search" element={<KnowledgeProduct />} />
          <Route path="knowledge/solution" element={<KnowledgeSource />} />
          <Route path="knowledge/evidence" element={<KnowledgeProject />} />
          <Route path="knowledge/observations" element={<KnowledgeProject />} />
          <Route path="knowledge/candidates" element={<KnowledgeProject />} />
          <Route path="knowledge/cases" element={<KnowledgeProject />} />
          <Route path="knowledge/patterns" element={<KnowledgeProject />} />
          <Route path="knowledge/playbooks" element={<Navigate to={{ pathname: "/knowledge/candidates", search: location.search }} replace />} />
          <Route path="knowledge/operations/capture" element={user?.isAdmin ? <KnowledgeOperations /> : <Navigate to="/knowledge" replace />} />
          <Route path="knowledge/operations/ingest" element={user?.isAdmin ? <KnowledgeOperations /> : <Navigate to="/knowledge" replace />} />
          <Route path="knowledge/operations/index" element={user?.isAdmin ? <KnowledgeOperations /> : <Navigate to="/knowledge" replace />} />
          <Route path="knowledge/operations/wiki-generation" element={user?.isAdmin ? <KnowledgeWikiGeneration /> : <Navigate to={{ pathname: "/knowledge/wiki", search: location.search }} replace />} />
          <Route path="tokens/agents" element={user?.isAdmin ? <Navigate to="/admin?view=tokens&section=agents" replace /> : <TokensPage />} />
          <Route path="tokens" element={user?.isAdmin ? <Navigate to="/admin?view=tokens" replace /> : <TokensPage />} />
          <Route path="users/requests" element={user?.isAdmin ? <Navigate to="/admin?view=users&section=requests" replace /> : <Navigate to="/projects" replace />} />
          <Route path="users/permissions" element={user?.isAdmin ? <Navigate to="/admin?view=users&section=permissions" replace /> : <Navigate to="/projects" replace />} />
          <Route path="users" element={user?.isAdmin ? <Navigate to="/admin?view=users" replace /> : <Navigate to="/projects" replace />} />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </AuthContext.Provider>
  );
}
