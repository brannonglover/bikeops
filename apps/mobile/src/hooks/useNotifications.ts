import { useCallback, useEffect, useRef } from "react";
import {
  AppState,
  InteractionManager,
  type AppStateStatus,
  Linking,
} from "react-native";
import * as Notifications from "expo-notifications";
import { useRouter } from "expo-router";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import {
  registerForPushNotifications,
  setBadgeCount,
  type NotificationData,
} from "@/lib/notifications";
import {
  captureBookingDigestFromNotification,
  normalizeNotificationData,
  routeForNotification,
  routeForUniversalLink,
} from "@/lib/notification-routing";
import {
  CUSTOMER_MESSAGES_QUERY_KEY,
  prefetchChatForNotification,
} from "@/lib/chat-notification-prefetch";
import { refreshJobFromNotification } from "@/lib/job-cache-sync";
import {
  conversationsQueryKey,
  fetchStaffConversations,
  fetchStaffJobs,
  jobsQueryKey,
  prefetchStaffHomeData,
} from "@/lib/staff-queries";
import { type Conversation, type Job } from "@/lib/types";
import type { QueryClient } from "@tanstack/react-query";

export { CUSTOMER_MESSAGES_QUERY_KEY };

const FOREGROUND_REGISTER_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
const BADGE_SYNC_INTERVAL_MS = 60 * 1000;

function lastConversationMessage(conv: Conversation) {
  if (!conv.messages || conv.messages.length === 0) return null;
  return conv.messages[0] ?? null;
}

function hasUnreadStaffMessage(conv: Conversation): boolean {
  const lastMsg = lastConversationMessage(conv);
  if (!lastMsg || lastMsg.sender !== "CUSTOMER") return false;
  if (!conv.staffLastReadAt) return true;
  return new Date(lastMsg.createdAt) > new Date(conv.staffLastReadAt);
}

function staffBadgeCountFrom(
  conversations: Conversation[] | undefined,
  jobs: Job[] | undefined
): number {
  const unreadConversations = conversations
    ? conversations.filter(hasUnreadStaffMessage).length
    : 0;
  const pendingApprovals = jobs
    ? jobs.filter((job) => job.stage === "PENDING_APPROVAL").length
    : 0;
  return unreadConversations + pendingApprovals;
}

/**
 * Keep in step with getStaffBadgeCount in the web app's lib/push.ts, which
 * sets this number on pushes that arrive while the app is closed.
 */
async function getStaffBadgeCount(queryClient: QueryClient): Promise<number> {
  const [conversationsResult, jobsResult] = await Promise.allSettled([
    queryClient.fetchQuery({
      queryKey: conversationsQueryKey,
      queryFn: fetchStaffConversations,
    }),
    queryClient.fetchQuery({
      queryKey: jobsQueryKey,
      queryFn: fetchStaffJobs,
    }),
  ]);

  return staffBadgeCountFrom(
    conversationsResult.status === "fulfilled" ? conversationsResult.value : undefined,
    jobsResult.status === "fulfilled" ? jobsResult.value : undefined
  );
}

export function useNotifications() {
  const { role } = useAuth();
  const router = useRouter();
  const queryClient = useQueryClient();
  const registeredForRole = useRef<typeof role>(null);
  const coldStartPrefetchDone = useRef(false);
  const lastRegisteredAt = useRef(0);
  const syncingBadge = useRef(false);

  const warmChatFromNotification = useCallback(
    async (data: NotificationData | null, body?: string | null) => {
      if (!data || !role) return;
      await prefetchChatForNotification(queryClient, role, data, { body });
    },
    [queryClient, role]
  );

  const prefetchPresentedChatNotifications = useCallback(async () => {
    try {
      const notifications = await Notifications.getPresentedNotificationsAsync();
      await Promise.all(
        notifications.map((notification) =>
          warmChatFromNotification(
            normalizeNotificationData(notification.request.content.data),
            notification.request.content.body ?? null
          )
        )
      );
    } catch {
      // Not available on every platform/version; normal screen fetches remain.
    }
  }, [warmChatFromNotification]);

  const syncBadgeCount = useCallback(async () => {
    if (syncingBadge.current) return;
    syncingBadge.current = true;
    try {
      if (role === "staff") {
        await setBadgeCount(await getStaffBadgeCount(queryClient));
      } else if (role === "customer") {
        await setBadgeCount(0);
      } else {
        await setBadgeCount(0);
      }
    } finally {
      syncingBadge.current = false;
    }
  }, [role, queryClient]);

  useEffect(() => {
    if (!role) {
      registeredForRole.current = null;
      lastRegisteredAt.current = 0;
      setBadgeCount(0);
      return;
    }
    if (registeredForRole.current === role) return;

    let cancelled = false;
    const task = InteractionManager.runAfterInteractions(() => {
      registerForPushNotifications(role).then((token) => {
        if (cancelled) return;
        if (token) {
          registeredForRole.current = role;
          lastRegisteredAt.current = Date.now();
        }
      });
    });
    return () => {
      cancelled = true;
      task.cancel();
    };
  }, [role]);

  useEffect(() => {
    if (!role) return;

    const handleAppStateChange = (nextState: AppStateStatus) => {
      if (nextState === "active") {
        const now = Date.now();
        if (
          registeredForRole.current !== role ||
          now - lastRegisteredAt.current > FOREGROUND_REGISTER_INTERVAL_MS
        ) {
          lastRegisteredAt.current = now;
          registerForPushNotifications(role).then((token) => {
            if (token) registeredForRole.current = role;
          });
        }
        syncBadgeCount();
        prefetchPresentedChatNotifications();
        if (role === "customer") {
          queryClient.invalidateQueries({ queryKey: ["customer-jobs"] });
          queryClient.invalidateQueries({ queryKey: ["job-status"] });
        }
      }
    };

    const subscription = AppState.addEventListener("change", handleAppStateChange);
    return () => subscription.remove();
  }, [role, queryClient, syncBadgeCount, prefetchPresentedChatNotifications]);

  useEffect(() => {
    if (!role) return;
    const task = InteractionManager.runAfterInteractions(() => {
      syncBadgeCount();
      prefetchPresentedChatNotifications();
    });
    const id = setInterval(syncBadgeCount, BADGE_SYNC_INTERVAL_MS);
    return () => {
      task.cancel();
      clearInterval(id);
    };
  }, [role, syncBadgeCount, prefetchPresentedChatNotifications]);

  useEffect(() => {
    if (!role || coldStartPrefetchDone.current) return;
    coldStartPrefetchDone.current = true;

    if (role === "staff") {
      void prefetchStaffHomeData(queryClient);
    }

    Notifications.getLastNotificationResponseAsync().then((response) => {
      if (!response) return;
      void warmChatFromNotification(
        normalizeNotificationData(response.notification.request.content.data),
        response.notification.request.content.body ?? null
      );
    });
  }, [role, warmChatFromNotification, queryClient]);

  useEffect(() => {
    if (role !== "staff") return;

    const handleUrl = ({ url }: { url: string }) => {
      const route = routeForUniversalLink(url);
      if (route) router.replace(route as never);
    };

    Linking.getInitialURL().then((url) => {
      if (url) handleUrl({ url });
    });

    const sub = Linking.addEventListener("url", handleUrl);
    return () => sub.remove();
  }, [role, router]);

  // Follow the inbox and jobs as they change in the cache, so reading a thread
  // or approving a job updates the icon right away instead of on the next
  // timer tick. Opening an unread thread marks it read on the server, but
  // nothing updates the cached inbox, so refetch it once for that message.
  const refreshedUnread = useRef(new Set<string>());
  useEffect(() => {
    if (role !== "staff") return;

    const cache = queryClient.getQueryCache();
    return cache.subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "success") return;
      const [root, conversationId] = event.query.queryKey as unknown[];

      if (root === conversationsQueryKey[0] || root === jobsQueryKey[0]) {
        const conversations =
          queryClient.getQueryData<Conversation[]>(conversationsQueryKey);
        const jobs = queryClient.getQueryData<Job[]>(jobsQueryKey);
        if (conversations || jobs) {
          void setBadgeCount(staffBadgeCountFrom(conversations, jobs));
        }
        return;
      }

      if (root === "messages" && typeof conversationId === "string") {
        const conv = queryClient
          .getQueryData<Conversation[]>(conversationsQueryKey)
          ?.find((c) => c.id === conversationId);
        if (!conv || !hasUnreadStaffMessage(conv)) return;
        const lastId = lastConversationMessage(conv)?.id ?? "";
        const key = `${conversationId}:${lastId}`;
        if (refreshedUnread.current.has(key)) return;
        refreshedUnread.current.add(key);
        void queryClient.fetchQuery({
          queryKey: conversationsQueryKey,
          queryFn: fetchStaffConversations,
          staleTime: 0,
        });
      }
    });
  }, [role, queryClient]);

  useEffect(() => {
    if (!role) return;

    const responseSubscription =
      Notifications.addNotificationResponseReceivedListener((response) => {
        const data = normalizeNotificationData(
          response.notification.request.content.data
        );
        if (captureBookingDigestFromNotification(data)) {
          void Notifications.clearLastNotificationResponseAsync();
        }
        const route = data ? routeForNotification(data, role) : null;
        if (role === "staff") refreshJobFromNotification(queryClient, data);
        syncBadgeCount();
        void (async () => {
          await warmChatFromNotification(
            data,
            response.notification.request.content.body ?? null
          );
          if (route) {
            router.replace(route as never);
          }
        })();
      });

    return () => responseSubscription.remove();
  }, [role, router, queryClient, syncBadgeCount, warmChatFromNotification]);

  useEffect(() => {
    if (!role) return;

    const receivedSubscription =
      Notifications.addNotificationReceivedListener((notification) => {
        const data = normalizeNotificationData(
          notification.request.content.data
        );
        void warmChatFromNotification(
          data,
          notification.request.content.body ?? null
        );
        syncBadgeCount();
        if (role === "staff") refreshJobFromNotification(queryClient, data);
        if (
          role === "customer" &&
          (data?.type === "job_update" || data?.type === "new_message")
        ) {
          queryClient.invalidateQueries({ queryKey: ["customer-jobs"] });
          queryClient.invalidateQueries({
            queryKey: data.jobId ? ["job-status", data.jobId] : ["job-status"],
          });
        }
      });

    return () => receivedSubscription.remove();
  }, [role, queryClient, syncBadgeCount, warmChatFromNotification]);
}
