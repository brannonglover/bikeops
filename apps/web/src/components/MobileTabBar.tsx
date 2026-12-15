"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Hammer, MessageCircle, Users, Wrench } from "lucide-react";
import { useAppFeatures } from "@/contexts/AppFeaturesContext";
import { useStaffChatWaitingCount } from "@/contexts/StaffChatAttentionContext";

/**
 * Bottom tab bar for phones, mirroring the native staff app's tabs
 * (Jobs, Chat, Customers, Services). Everything else lives in the menu.
 */
const TABS = [
  { href: "/calendar", label: "Jobs", Icon: Hammer },
  { href: "/chat", label: "Chat", Icon: MessageCircle },
  { href: "/customers", label: "Customers", Icon: Users },
  { href: "/services", label: "Services", Icon: Wrench },
] as const;

export function MobileTabBar() {
  const pathname = usePathname() ?? "";
  const features = useAppFeatures();
  const chatWaitingCount = useStaffChatWaitingCount();

  const tabs = TABS.filter((t) => t.href !== "/chat" || features.chatEnabled);

  return (
    <nav
      aria-label="Primary"
      className="md:hidden fixed bottom-0 left-0 right-0 z-30 border-t border-surface-border bg-surface pb-[env(safe-area-inset-bottom,0px)]"
    >
      <ul className="flex h-[3.75rem] items-stretch">
        {tabs.map(({ href, label, Icon }) => {
          const isActive = href === "/calendar" ? pathname === "/calendar" : pathname.startsWith(href);
          const showBadge = href === "/chat" && chatWaitingCount > 0;
          return (
            <li key={href} className="flex-1">
              <Link
                href={href}
                aria-current={isActive ? "page" : undefined}
                className={`relative flex h-full flex-col items-center justify-center gap-0.5 text-[11px] font-semibold touch-manipulation transition-colors ${
                  isActive ? "text-amber-600 dark:text-amber-500" : "text-text-muted"
                }`}
              >
                <span className="relative">
                  <Icon className="h-6 w-6" strokeWidth={isActive ? 2.4 : 2} aria-hidden />
                  {showBadge && (
                    <span
                      className="absolute -right-1 -top-0.5 h-2.5 w-2.5 rounded-full bg-emerald-500 ring-2 ring-surface"
                      aria-hidden
                    />
                  )}
                </span>
                {label}
                {showBadge && <span className="sr-only">, conversations waiting for your reply</span>}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
