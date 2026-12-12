import { useState } from "react";
import { Outlet, useLocation, useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell, ChevronRight, Menu, Search } from "lucide-react";
import { useSession } from "../features/auth/AuthGuard";
import { api, broadcastAuthSignal, send } from "../services/api";
import { Sidebar } from "./components/Sidebar";

export function AppShell() {
  const [open, setOpen] = useState(false); const [collapsed, setCollapsed] = useState(false); const location = useLocation(); const navigate = useNavigate(); const queryClient = useQueryClient(); const session = useSession();
  const logout = useMutation({ mutationFn: ()=>send("/auth/logout",undefined), onSuccess:()=>{queryClient.clear();broadcastAuthSignal("logout");navigate("/login",{replace:true});} });
  const title = location.pathname === "/" ? "Dashboard" : location.pathname.split("/").at(-1)?.replaceAll("-", " ").replace(/\b\w/g, c => c.toUpperCase()) ?? "Dashboard";
  const currentCompany=session.data?.companies.find(company=>company.id===session.data.activeCompanyId);
  const activeYear=useQuery({queryKey:["inventory","active-financial-year",currentCompany?.id],queryFn:()=>api<{financialYear:{code:string}|null}>("/financial-years/active"),enabled:!!currentCompany?.permissions.includes("financial_years.view")});
  return <div className="app-frame">
    <Sidebar
      session={session.data}
      company={currentCompany}
      financialYear={activeYear.data?.financialYear?.code}
      open={open}
      collapsed={collapsed}
      onClose={() => setOpen(false)}
      onToggleCollapse={() => setCollapsed(!collapsed)}
      onSelectCompany={() => navigate("/companies/select")}
      onSignOut={() => logout.mutate()}
    />
    <main className="main-area"><header className="topbar"><button className="icon-button menu-button" onClick={() => setOpen(true)} aria-label="Open navigation"><Menu size={20}/></button><div className="breadcrumbs"><span>{currentCompany?.name??"Workspace"}</span><ChevronRight size={14}/><b>{title}</b></div><div className="top-actions"><label className="global-search"><Search size={16}/><input placeholder="Search anything..."/><kbd>⌘ K</kbd></label><button className="icon-button notification" aria-label="Notifications"><Bell size={19}/><i/></button><button className="top-avatar" onClick={()=>logout.mutate()} title="Sign out">{session.data?.user.displayName.slice(0,1).toUpperCase()??"S"}</button></div></header><div className="page-content"><Outlet /></div><footer className="app-footer"><span>StockERP <span className="footer-dot">•</span> Business management workspace</span><span>Authentication & company management</span></footer></main>
  </div>;
}
