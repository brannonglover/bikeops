import { useEffect, useState } from "react";
import { Redirect } from "expo-router";
import * as Notifications from "expo-notifications";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import { LoadingScreen } from "@/components/ui/LoadingScreen";
import {
  captureBookingDigestFromNotification,
  defaultRouteForRole,
  normalizeNotificationData,
  routeForNotification,
} from "@/lib/notification-routing";
import { prefetchStaffHomeData } from "@/lib/staff-queries";
import {
  customerJobsSummaryQueryKey,
  fetchCustomerJobsSummary,
} from "@/lib/customer-load-priority";
import { prefetchChatForNotification } from "@/lib/chat-notification-prefetch";

type LaunchRoute = string | null | "pending";

export default function Index() {
  const { role, loading } = useAuth();
  const queryClient = useQueryClient();
  const [launchRoute, setLaunchRoute] = useState<LaunchRoute>("pending");
  const [bootTimedOut, setBootTimedOut] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setBootTimedOut(true), 2000);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (loading) return;

    if (!role) {
      setLaunchRoute("/(auth)/login");
      return;
    }

    if (role === "staff") {
      void prefetchStaffHomeData(queryClient);
    } else if (role === "customer") {
      void queryClient.prefetchQuery({
        queryKey: customerJobsSummaryQueryKey,
        queryFn: fetchCustomerJobsSummary,
      });
    }

    // Decide the destination before redirecting: <Redirect> fires once and
    // this screen unmounts, so a route chosen after it is lost. The lookup
    // is a local call, but cap it so a slow one can't hold the loader open.
    let cancelled = false;
    (async () => {
      const response = await Promise.race([
        Notifications.getLastNotificationResponseAsync().catch(() => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 750)),
      ]);
      const data = response
        ? normalizeNotificationData(response.notification.request.content.data)
        : null;
      if (captureBookingDigestFromNotification(data)) {
        void Notifications.clearLastNotificationResponseAsync();
      }
      const notificationRoute = data ? routeForNotification(data, role) : null;

      // Warm the chat in the background; the chat screen fetches anyway.
      if (data?.type === "new_message") {
        void prefetchChatForNotification(queryClient, role, data, {
          body: response?.notification.request.content.body ?? null,
        });
      }

      if (!cancelled) {
        setLaunchRoute(notificationRoute ?? defaultRouteForRole(role));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [role, loading, queryClient]);

  const canLeaveLoader =
    bootTimedOut || (!loading && launchRoute !== "pending");

  if (!canLeaveLoader) {
    return <LoadingScreen message="Starting BikeOps..." />;
  }

  const href =
    launchRoute !== "pending"
      ? launchRoute
      : role
        ? defaultRouteForRole(role)
        : "/(auth)/login";

  return <Redirect href={href as never} />;
}
