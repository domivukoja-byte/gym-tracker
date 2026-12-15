import { NavLink, useLocation } from "react-router-dom";
import { CalendarDays, Dumbbell, LayoutDashboard, Library, Settings as SettingsIcon } from "lucide-react";

const items = [
  { to: "/", label: "Dashboard", icon: LayoutDashboard, end: true },
  { to: "/log", label: "Log", icon: Dumbbell },
  { to: "/history", label: "History", icon: CalendarDays },
  { to: "/exercises", label: "Exercises", icon: Library },
  { to: "/settings", label: "Settings", icon: SettingsIcon },
];

/** The tabs in bar order, for swiping between them (see SwipeNav). */
export const TAB_PATHS = items.map((i) => i.to);

function cls(active: boolean) {
  return [
    "flex flex-col items-center gap-0.5 rounded-lg px-2 py-1.5 text-[11px] font-medium transition",
    active ? "text-amber-400" : "text-stone-400 hover:text-stone-200",
  ].join(" ");
}

export default function Nav() {
  const loc = useLocation();
  return (
    <>
      {/* Desktop sidebar */}
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-60 flex-col border-r border-line bg-panel/60 px-4 py-6 lg:flex">
        <div className="mb-8 flex items-center gap-2.5 px-2">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-amber-500/15 text-amber-400">
            <Dumbbell className="h-5 w-5" />
          </div>
          <div>
            <div className="text-sm font-bold text-white">Gym Tracker</div>
            <div className="text-[11px] text-stone-500">progress, not spreadsheets</div>
          </div>
        </div>
        <nav className="flex flex-col gap-1">
          {items.map(({ to, label, icon: Icon, end }) => (
            <NavLink key={to} to={to} end={end} className={({ isActive }) => cls(isActive)}>
              {({ isActive }) => (
                <div
                  className={[
                    "flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm",
                    isActive ? "bg-amber-500/10 text-amber-400" : "text-stone-400 hover:bg-white/5 hover:text-stone-200",
                  ].join(" ")}
                >
                  <Icon className="h-4.5 w-4.5" />
                  {label}
                </div>
              )}
            </NavLink>
          ))}
        </nav>
      </aside>

      {/* Mobile bottom bar */}
      <nav className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-panel/95 pb-[env(safe-area-inset-bottom)] backdrop-blur lg:hidden">
        <div className="flex w-full">
          {items.map(({ to, label, icon: Icon, end }) => {
            const active = end ? loc.pathname === to : loc.pathname.startsWith(to);
            return (
              <NavLink key={to} to={to} end={end} className={`${cls(active)} flex-1`} aria-current={active ? "page" : undefined}>
                <Icon className="h-5 w-5" />
                {label}
              </NavLink>
            );
          })}
        </div>
      </nav>
    </>
  );
}
