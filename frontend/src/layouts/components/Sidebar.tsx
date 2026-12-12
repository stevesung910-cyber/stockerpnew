import {
  Boxes,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Settings,
  X,
} from "lucide-react";
import { NavLink } from "react-router-dom";
import { useSession } from "../../features/auth/AuthGuard";
import { groups } from "../navigation";

type SessionData = NonNullable<ReturnType<typeof useSession>["data"]>;
type Company = SessionData["companies"][number];

interface SidebarProps {
  session: SessionData | undefined;
  company: Company | undefined;
  financialYear?: string;
  open: boolean;
  collapsed: boolean;
  onClose: () => void;
  onToggleCollapse: () => void;
  onSelectCompany: () => void;
  onSignOut: () => void;
}

export function Sidebar({
  session,
  company,
  financialYear,
  open,
  collapsed,
  onClose,
  onToggleCollapse,
  onSelectCompany,
  onSignOut,
}: SidebarProps) {
  return (
    <>
      {open && (
        <button
          className="scrim"
          aria-label="Close navigation"
          onClick={onClose}
        />
      )}

      <aside
        className={`sidebar ${open ? "sidebar-open" : ""} ${
          collapsed ? "sidebar-collapsed" : ""
        }`}
      >
        <div className="brand-row">
          <div className="brand-mark">
            <Boxes size={20} />
          </div>

          {!collapsed && (
            <div className="brand-name">
              Stock<span>ERP</span>
            </div>
          )}

          <button
            className="icon-button mobile-close"
            onClick={onClose}
            aria-label="Close menu"
          >
            <X size={18} />
          </button>
        </div>

        {!collapsed && (
          <div className="company-picker-wrap">
            <button className="company-picker" onClick={onSelectCompany}>
              <span className="company-logo">
                {company?.name.slice(0, 1).toUpperCase() ?? "A"}
              </span>

              <span className="company-info">
                <b>{company?.name ?? "Select company"}</b>
                <small>
                  {company?.role ?? "Company workspace"}
                  {financialYear ? ` · ${financialYear}` : ""}
                </small>
              </span>

              <ChevronDown size={16} />
            </button>
          </div>
        )}

        <nav className="side-nav">
          {groups.map((group) => {
            const items = group.items.filter((item) =>
              company?.permissions?.includes(item.permission)
            );

            if (!items.length) return null;

            return (
              <section className="nav-group" key={group.title}>
                {!collapsed && (
                  <div className="nav-heading">{group.title}</div>
                )}

                {items.map((item) => (
                  <NavLink
                    key={item.label}
                    to={item.path}
                    end={item.path === "/"}
                    title={collapsed ? item.label : undefined}
                    className={({ isActive }) =>
                      `nav-item ${isActive ? "active" : ""}`
                    }
                    onClick={onClose}
                  >
                    <item.icon size={18} />
                    {!collapsed && <span>{item.label}</span>}
                  </NavLink>
                ))}
              </section>
            );
          })}
        </nav>

        <div className="sidebar-bottom">
          {session?.canManageGmail && (
            <NavLink
              to="/settings/integrations/google-gmail"
              className="nav-item"
              title="Google Gmail"
              onClick={onClose}
            >
              <Settings size={18} />
              {!collapsed && <span>Google Gmail</span>}
            </NavLink>
          )}

          {company?.permissions.includes("company.view") && (
            <NavLink
              to="/settings/company"
              className="nav-item"
              onClick={onClose}
            >
              <Settings size={18} />
              {!collapsed && <span>Company settings</span>}
            </NavLink>
          )}

          <div className="profile">
            <div className="avatar">
              {session?.user.displayName.slice(0, 1).toUpperCase() ?? "S"}
            </div>

            {!collapsed && (
              <div className="profile-text">
                <b>{session?.user.displayName ?? "Workspace"}</b>
                <small>{session?.user.email ?? ""}</small>

                {session && !session.user.emailVerifiedAt && (
                  <NavLink to="/verify-email" onClick={onClose}>
                    Verify email for recovery
                  </NavLink>
                )}
              </div>
            )}

            <button
              className="signout-button"
              onClick={onSignOut}
              title="Sign out"
            >
              ↗
            </button>
          </div>
        </div>

        <button
          className="collapse-button"
          onClick={onToggleCollapse}
          aria-label="Toggle sidebar"
        >
          {collapsed ? (
            <ChevronRight size={16} />
          ) : (
            <ChevronLeft size={16} />
          )}
        </button>
      </aside>
    </>
  );
}
