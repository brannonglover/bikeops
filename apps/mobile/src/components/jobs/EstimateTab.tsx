import { useCallback, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ActivityIndicator,
  Alert,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import { api } from "@/lib/api";
import type { Job, Product, Service } from "@/lib/types";
import { colors, spacing, fontSize, borderRadius } from "@/lib/theme";
import { useTheme, type AppTheme } from "@/lib/ThemeContext";
import { Button } from "@/components/ui/Button";
import { KeyboardDoneTextInput } from "@/components/ui/KeyboardDoneTextInput";
import { formatCurrency } from "@/lib/format";
import {
  estimateBikeName,
  estimateDeliveryLabel,
  formatEstimateWhen,
  groupEstimateItemsByBike,
  WHOLE_JOB_LABEL,
  type Estimate,
  type EstimateBikeRef,
  type EstimateDecision,
  type EstimateDelivery,
} from "@/lib/estimates";

type CatalogEntry = { id: string; name: string; price: number };
type Answer = "APPROVED" | "DECLINED";

type DraftItem = {
  key: string;
  source: "service" | "product" | "custom";
  refId?: string;
  name: string;
  quantity: number;
  unitPrice: number;
  jobBikeId: string | null;
};

type Notice = { tone: "ok" | "warn" | "error"; text: string };

const CLOSED_STAGES = new Set(["COMPLETED", "CANCELLED"]);

let draftSeq = 0;
const nextKey = () => `d${++draftSeq}`;

function toNumber(value: unknown): number {
  const n = typeof value === "string" ? parseFloat(value) : Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function errorText(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback;
}

/** The job's bikes in board order, named for estimate section headings. */
function bikeRefs(job: Job): EstimateBikeRef[] {
  return [...(job.jobBikes ?? [])]
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
    .map((b) => ({ id: b.id, name: estimateBikeName(b) }));
}

/** Violet "waiting" palette for the open estimate, tuned per theme. */
function violet(theme: AppTheme) {
  return theme.dark
    ? {
        bg: "rgba(139, 92, 246, 0.12)",
        border: "rgba(139, 92, 246, 0.3)",
        divider: "rgba(139, 92, 246, 0.2)",
        heading: "#ddd6fe",
        text: "#c4b5fd",
      }
    : {
        bg: "rgba(245, 243, 255, 0.7)",
        border: "#ddd6fe",
        divider: "#ede9fe",
        heading: "#4c1d95",
        text: "#5b21b6",
      };
}

interface EstimateTabProps {
  job: Job;
  onJobUpdated: (job: Job) => void;
}

export function EstimateTab({ job, onJobUpdated }: EstimateTabProps) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  /** The open estimate staff are adding items to. */
  const [addingToId, setAddingToId] = useState<string | null>(null);

  const bikes = useMemo(() => bikeRefs(job), [job]);

  const {
    data: estimates,
    error: loadError,
    refetch,
    isFetching,
  } = useQuery({
    queryKey: ["job-estimates", job.id],
    queryFn: async () => {
      const { data } = await api.get<{ estimates: Estimate[] }>(`/api/jobs/${job.id}/estimates`);
      return data.estimates;
    },
    // The customer can answer at any time; check again whenever the tab opens.
    staleTime: 0,
  });

  const refreshAll = useCallback(async () => {
    await refetch();
    try {
      const { data } = await api.get<Job>(`/api/jobs/${job.id}`);
      onJobUpdated(data);
    } catch {
      // The job screen refreshes itself on pull; a stale stage here is harmless.
    }
  }, [refetch, job.id, onJobUpdated]);

  const open = estimates?.find((e) => e.status === "SENT") ?? null;
  const past = estimates?.filter((e) => e.status !== "SENT") ?? [];
  const jobOpen = job.stage !== "PENDING_APPROVAL" && !CLOSED_STAGES.has(job.stage);
  const adding = jobOpen && open !== null && addingToId === open.id;

  async function copyLink() {
    try {
      const { data } = await api.get<{ statusUrl?: string }>(`/api/jobs/${job.id}/customer-links`);
      if (typeof data.statusUrl !== "string") throw new Error();
      await Clipboard.setStringAsync(data.statusUrl);
      setNotice({ tone: "ok", text: "Estimate link copied." });
    } catch {
      setNotice({ tone: "error", text: "Could not copy the link." });
    }
  }

  function withdraw(estimate: Estimate) {
    Alert.alert("Withdraw estimate?", "The customer will no longer be able to approve it.", [
      { text: "Keep it", style: "cancel" },
      {
        text: "Withdraw",
        style: "destructive",
        onPress: async () => {
          setBusy(true);
          try {
            await api.post(`/api/jobs/${job.id}/estimates/${estimate.id}/cancel`);
            setNotice({ tone: "ok", text: "Estimate withdrawn." });
            await refreshAll();
          } catch (e) {
            setNotice({ tone: "error", text: errorText(e, "Could not withdraw the estimate") });
          } finally {
            setBusy(false);
          }
        },
      },
    ]);
  }

  async function recordAnswer(estimate: Estimate, decisions: Record<string, Answer>) {
    setBusy(true);
    try {
      const { data } = await api.post<{ estimate: Estimate }>(
        `/api/jobs/${job.id}/estimates/${estimate.id}/respond`,
        { decisions }
      );
      const answered = data.estimate;
      const approved = answered.items.filter((i) => i.decision === "APPROVED").length;
      setNotice({
        tone: "ok",
        text:
          answered.approvedTotal > 0
            ? `Saved. ${approved} approved item(s) added to the invoice.`
            : "Saved. Nothing was added to the invoice.",
      });
      await refreshAll();
      return true;
    } catch (e) {
      setNotice({ tone: "error", text: errorText(e, "Could not save the answer") });
      void refetch();
      return false;
    } finally {
      setBusy(false);
    }
  }

  /** Sends a new estimate, or adds the drafted items to the one that's open. */
  async function send(draft: { items: DraftItem[]; message: string; waitOnCustomer: boolean }) {
    const addingTo = adding ? open : null;
    setBusy(true);
    setNotice(null);
    try {
      const { data } = await api.post<{ delivery: EstimateDelivery | null }>(
        `/api/jobs/${job.id}/estimates${addingTo ? `/${addingTo.id}/items` : ""}`,
        {
          message: draft.message.trim() || null,
          ...(!addingTo && { waitOnCustomer: draft.waitOnCustomer }),
          items: draft.items.map((i) => {
            const common = { quantity: i.quantity, unitPrice: i.unitPrice, jobBikeId: i.jobBikeId };
            if (i.source === "service") return { serviceId: i.refId, ...common };
            if (i.source === "product") return { productId: i.refId, ...common };
            return { name: i.name, ...common };
          }),
        }
      );
      const d = data.delivery;
      const channels = d
        ? ([d.push && "app", d.sms && "text", d.email && "email"].filter(Boolean) as string[])
        : [];
      setNotice(
        d && (d.sms || d.email)
          ? { tone: "ok", text: `${addingTo ? "Updated estimate" : "Estimate"} sent by ${channels.join(" and ")}.` }
          : {
              tone: "warn",
              text: `${addingTo ? "Items added, but the update" : "Estimate saved, but it"} wasn't sent: ${
                d?.notSentReason ?? "delivery failed."
              } Copy the customer link and send it yourself.`,
            }
      );
      setAddingToId(null);
      await refreshAll();
      return true;
    } catch (e) {
      setNotice({ tone: "error", text: errorText(e, "Could not send the estimate") });
      // The customer may have answered in the meantime; the draft stays, as a new estimate.
      void refetch();
      return false;
    } finally {
      setBusy(false);
    }
  }

  if (loadError && !estimates) {
    return (
      <View style={[styles.notice, styles.noticeError]}>
        <Text style={[styles.noticeText, styles.noticeErrorText]}>
          {errorText(loadError, "Could not load estimates")}
        </Text>
        <TouchableOpacity onPress={() => void refetch()} disabled={isFetching}>
          <Text style={[styles.noticeText, styles.noticeErrorText, styles.link]}>Try again</Text>
        </TouchableOpacity>
      </View>
    );
  }
  if (!estimates) {
    return (
      <View style={styles.loading}>
        <ActivityIndicator color={theme.textSecondary} />
      </View>
    );
  }

  return (
    <View style={styles.root}>
      {notice && (
        <View
          style={[
            styles.notice,
            notice.tone === "ok"
              ? styles.noticeOk
              : notice.tone === "warn"
                ? styles.noticeWarn
                : styles.noticeError,
          ]}
        >
          <Text
            style={[
              styles.noticeText,
              notice.tone === "ok"
                ? styles.noticeOkText
                : notice.tone === "warn"
                  ? styles.noticeWarnText
                  : styles.noticeErrorText,
            ]}
          >
            {notice.text}
          </Text>
        </View>
      )}

      {open && (
        <OpenEstimate
          key={open.id}
          adding={adding}
          onAdd={jobOpen ? () => setAddingToId(open.id) : undefined}
          bikes={bikes}
          estimate={open}
          busy={busy}
          onCopyLink={() => void copyLink()}
          onWithdraw={() => withdraw(open)}
          onRecord={(decisions) => recordAnswer(open, decisions)}
        />
      )}
      {open && !adding ? null : job.stage === "PENDING_APPROVAL" ? (
        <Text style={styles.muted}>Confirm the booking before sending an estimate.</Text>
      ) : CLOSED_STAGES.has(job.stage) ? (
        <Text style={styles.muted}>This job is closed, so estimates can&apos;t be sent.</Text>
      ) : (
        <EstimateBuilder
          bikes={bikes}
          busy={busy}
          alreadyWaiting={job.stage === "WAITING_ON_CUSTOMER"}
          hasCustomer={Boolean(job.customerId)}
          addingToTotal={adding && open ? open.total : null}
          onCancel={() => setAddingToId(null)}
          onSend={send}
        />
      )}

      {past.length > 0 && (
        <View>
          <Text style={styles.sectionTitle}>Past estimates</Text>
          <View style={{ gap: spacing[3] }}>
            {past.map((e) => (
              <PastEstimate key={e.id} estimate={e} bikes={bikes} />
            ))}
          </View>
        </View>
      )}
    </View>
  );
}

/** Bike heading with its subtotal; renders nothing for an estimate that isn't broken out. */
function GroupHeading({ name, subtotal }: { name: string | null; subtotal: number }) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  if (!name) return null;
  return (
    <View style={styles.groupHeading}>
      <Text style={styles.groupHeadingText} numberOfLines={1}>
        {name.toUpperCase()}
      </Text>
      <Text style={styles.groupHeadingText}>{formatCurrency(subtotal)}</Text>
    </View>
  );
}

function DecisionBadge({ decision }: { decision: EstimateDecision }) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const [boxStyle, textStyle, label] =
    decision === "APPROVED"
      ? [styles.badgeApproved, styles.badgeApprovedText, "Approved"]
      : decision === "DECLINED"
        ? [styles.badgeDeclined, styles.badgeDeclinedText, "Declined"]
        : [styles.badgePending, styles.badgePendingText, "—"];
  return (
    <View style={[styles.badge, boxStyle]}>
      <Text style={[styles.badgeText, textStyle]}>{label}</Text>
    </View>
  );
}

function PastEstimate({ estimate: e, bikes }: { estimate: Estimate; bikes: EstimateBikeRef[] }) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const approvedCount = e.items.filter((i) => i.decision === "APPROVED").length;
  const title =
    e.status === "CANCELLED"
      ? "Withdrawn"
      : e.approvedTotal > 0
        ? `Approved ${approvedCount} of ${e.items.length}`
        : "Declined";

  return (
    <View style={styles.pastCard}>
      <Text style={styles.pastTitle}>
        {title}
        {e.respondedByStaff && <Text style={styles.mutedInline}> · recorded by staff</Text>}
      </Text>
      <Text style={styles.small}>
        Sent {formatEstimateWhen(e.sentAt)}
        {e.respondedAt ? ` · answered ${formatEstimateWhen(e.respondedAt)}` : ""}
      </Text>
      {e.customerComment ? (
        <Text style={styles.quote}>&ldquo;{e.customerComment}&rdquo;</Text>
      ) : null}
      {groupEstimateItemsByBike(e.items, bikes, (i) => i.lineTotal).map((g) => (
        <View key={g.jobBikeId ?? "job"} style={{ marginTop: spacing[2] }}>
          <GroupHeading name={g.name} subtotal={g.subtotal} />
          <View style={{ gap: spacing[1.5] }}>
            {g.items.map((i) => (
              <View key={i.id} style={styles.pastRow}>
                <DecisionBadge decision={e.status === "CANCELLED" ? "PENDING" : i.decision} />
                <Text
                  style={[styles.pastItemName, i.decision === "DECLINED" && styles.mutedInline]}
                  numberOfLines={1}
                >
                  {i.name}
                  {i.quantity > 1 && <Text style={styles.qty}> × {i.quantity}</Text>}
                </Text>
                <Text style={styles.amount}>{formatCurrency(i.lineTotal)}</Text>
              </View>
            ))}
          </View>
        </View>
      ))}
      {e.status === "RESPONDED" && e.items.some((i) => i.decision === "DECLINED") && (
        <Text style={[styles.small, { marginTop: spacing[2] }]}>
          Declined items are kept here as recommended work for a future visit.
        </Text>
      )}
    </View>
  );
}

function OpenEstimate({
  bikes,
  estimate,
  busy,
  adding,
  onAdd,
  onCopyLink,
  onWithdraw,
  onRecord,
}: {
  bikes: EstimateBikeRef[];
  estimate: Estimate;
  busy: boolean;
  /** Items are being added below, so the other actions step aside. */
  adding: boolean;
  /** Absent when the job can't take more items. */
  onAdd?: () => void;
  onCopyLink: () => void;
  onWithdraw: () => void;
  onRecord: (decisions: Record<string, Answer>) => Promise<boolean>;
}) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const v = violet(theme);
  const [recording, setRecording] = useState(false);
  const [decisions, setDecisions] = useState<Record<string, Answer>>({});
  const delivered = estimateDeliveryLabel(estimate);
  const allDecided = estimate.items.every((i) => decisions[i.id]);

  return (
    <View style={[styles.openCard, { backgroundColor: v.bg, borderColor: v.border }]}>
      <View style={styles.openHeader}>
        <View style={{ flex: 1 }}>
          <Text style={[styles.openTitle, { color: v.heading }]}>Waiting on the customer</Text>
          <Text style={[styles.small, { color: v.text, marginTop: 2 }]}>
            Sent {formatEstimateWhen(estimate.sentAt)}
            {delivered ? ` ${delivered}` : " · not delivered, so copy the link to send it"}
          </Text>
        </View>
        <Text style={styles.total}>{formatCurrency(estimate.total)}</Text>
      </View>

      {estimate.message ? <Text style={styles.message}>{estimate.message}</Text> : null}

      {groupEstimateItemsByBike(estimate.items, bikes, (i) => i.lineTotal).map((g) => (
        <View key={g.jobBikeId ?? "job"} style={{ marginTop: spacing[3] }}>
          <GroupHeading name={g.name} subtotal={g.subtotal} />
          <View style={[styles.itemList, { borderColor: v.divider }]}>
            {g.items.map((item, idx) => (
              <View
                key={item.id}
                style={[
                  styles.openRow,
                  idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: v.divider },
                ]}
              >
                <View style={styles.openRowTop}>
                  <Text style={styles.itemName}>
                    {item.name}
                    {item.quantity > 1 && <Text style={styles.qty}> × {item.quantity}</Text>}
                  </Text>
                  <Text style={styles.amount}>{formatCurrency(item.lineTotal)}</Text>
                </View>
                {recording && (
                  <View style={styles.segment}>
                    {(["APPROVED", "DECLINED"] as const).map((d) => {
                      const selected = decisions[item.id] === d;
                      return (
                        <TouchableOpacity
                          key={d}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          onPress={() => setDecisions((prev) => ({ ...prev, [item.id]: d }))}
                          style={[
                            styles.segmentButton,
                            selected && {
                              backgroundColor:
                                d === "APPROVED" ? colors.emerald[600] : colors.red[600],
                            },
                          ]}
                        >
                          <Text style={[styles.segmentText, selected && { color: colors.white }]}>
                            {d === "APPROVED" ? "Approve" : "Decline"}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                )}
              </View>
            ))}
          </View>
        </View>
      ))}

      {recording ? (
        <View style={{ marginTop: spacing[3], gap: spacing[2] }}>
          {!allDecided && <Text style={styles.small}>Choose approve or decline for each item.</Text>}
          <View style={styles.actionRow}>
            <Button
              title="Save answer"
              size="sm"
              loading={busy}
              disabled={!allDecided}
              onPress={async () => {
                if (await onRecord(decisions)) {
                  setRecording(false);
                  setDecisions({});
                }
              }}
            />
            <Button
              title="Cancel"
              size="sm"
              variant="ghost"
              onPress={() => {
                setRecording(false);
                setDecisions({});
              }}
            />
          </View>
        </View>
      ) : adding ? null : (
        <>
          <View style={[styles.actionRow, { marginTop: spacing[3] }]}>
            {onAdd && <Button title="Add items" size="sm" disabled={busy} onPress={onAdd} />}
            <Button title="Copy link" size="sm" variant="secondary" onPress={onCopyLink} />
            <Button
              title="Record answer"
              size="sm"
              variant="secondary"
              disabled={busy}
              onPress={() => setRecording(true)}
            />
            <TouchableOpacity onPress={onWithdraw} disabled={busy} style={styles.withdraw}>
              <Text style={styles.withdrawText}>Withdraw</Text>
            </TouchableOpacity>
          </View>
          <Text style={[styles.small, { marginTop: spacing[2] }]}>
            Customer answered by phone or at the counter? Use Record answer.
          </Text>
        </>
      )}
    </View>
  );
}

function EstimateBuilder({
  bikes,
  busy,
  alreadyWaiting,
  hasCustomer,
  addingToTotal,
  onCancel,
  onSend,
}: {
  bikes: EstimateBikeRef[];
  busy: boolean;
  alreadyWaiting: boolean;
  hasCustomer: boolean;
  /** Total of the open estimate these items join; null for a new estimate. */
  addingToTotal: number | null;
  onCancel: () => void;
  onSend: (draft: { items: DraftItem[]; message: string; waitOnCustomer: boolean }) => Promise<boolean>;
}) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const multiBike = bikes.length > 1;

  const [items, setItems] = useState<DraftItem[]>([]);
  const [message, setMessage] = useState("");
  const [waitOnCustomer, setWaitOnCustomer] = useState(true);
  const [mode, setMode] = useState<"service" | "product" | "custom">("service");
  const [search, setSearch] = useState("");
  const [customName, setCustomName] = useState("");
  const [customPrice, setCustomPrice] = useState("");

  // New lines go to this bike. On a multi-bike job it starts on the first bike,
  // so the estimate is broken out per bike unless staff pick "Whole job".
  const [targetBikeId, setTargetBikeId] = useState<string | null>(bikes[0]?.id ?? null);
  const defaultBikeId = bikes.some((b) => b.id === targetBikeId) ? targetBikeId : null;
  const groups = groupEstimateItemsByBike(items, bikes, (i) => i.unitPrice * i.quantity);

  // Same cache keys as the Invoice tab, so the catalog loads once per job screen.
  const { data: services = [] } = useQuery({
    queryKey: ["services"],
    queryFn: async () => (await api.get<Service[]>("/api/services")).data,
    select: (data): CatalogEntry[] =>
      data.filter((s) => !s.isSystem).map((s) => ({ id: s.id, name: s.name, price: toNumber(s.price) })),
  });
  const { data: products = [] } = useQuery({
    queryKey: ["products"],
    queryFn: async () => (await api.get<Product[]>("/api/products")).data,
    select: (data): CatalogEntry[] =>
      data.map((p) => ({ id: p.id, name: p.name, price: toNumber(p.price) })),
  });

  const matches = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = mode === "service" ? services : products;
    return (q ? list.filter((e) => e.name.toLowerCase().includes(q)) : list).slice(0, 8);
  }, [mode, search, services, products]);

  const adding = addingToTotal !== null;
  const draftTotal = items.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0);
  const total = draftTotal + (addingToTotal ?? 0);

  function addCatalog(entry: CatalogEntry) {
    setItems((prev) => [
      ...prev,
      {
        key: nextKey(),
        source: mode === "product" ? "product" : "service",
        refId: entry.id,
        name: entry.name,
        quantity: 1,
        unitPrice: entry.price,
        jobBikeId: defaultBikeId,
      },
    ]);
    setSearch("");
  }

  function addCustom() {
    const name = customName.trim();
    const price = parseFloat(customPrice.replace(/[$,\s]/g, ""));
    if (!name || !Number.isFinite(price) || price < 0) return;
    setItems((prev) => [
      ...prev,
      {
        key: nextKey(),
        source: "custom",
        name,
        quantity: 1,
        unitPrice: Math.round(price * 100) / 100,
        jobBikeId: defaultBikeId,
      },
    ]);
    setCustomName("");
    setCustomPrice("");
  }

  const update = (key: string, patch: Partial<DraftItem>) =>
    setItems((prev) => prev.map((i) => (i.key === key ? { ...i, ...patch } : i)));

  /** Moves a line to the next bike, then "Whole job", then back to the first bike. */
  function cycleBike(item: DraftItem) {
    const order: (string | null)[] = [...bikes.map((b) => b.id), null];
    const next = order[(order.indexOf(item.jobBikeId) + 1) % order.length] ?? null;
    update(item.key, { jobBikeId: next });
  }

  const bikeLabel = (id: string | null) => bikes.find((b) => b.id === id)?.name ?? WHOLE_JOB_LABEL;

  return (
    <View style={{ gap: spacing[4] }}>
      <View>
        <Text style={styles.sectionTitle}>{adding ? "Add to this estimate" : "New estimate"}</Text>
        <Text style={styles.body}>
          {adding
            ? "These items join the estimate the customer already has, and they're sent the updated version to review."
            : "Add the work you recommend. The customer approves or declines each item from their phone, and approved items go straight onto the invoice. Nothing is billed until they approve."}
        </Text>
        {!hasCustomer && (
          <Text style={[styles.body, styles.warnText, { marginTop: spacing[2] }]}>
            No customer is linked to this job, so you&apos;ll need to copy the link and send it yourself.
          </Text>
        )}
      </View>

      <View style={styles.panel}>
        {multiBike && (
          <View style={{ marginBottom: spacing[3] }}>
            <Text style={styles.label}>ADDING TO</Text>
            <View style={styles.chips}>
              {[...bikes, { id: null, name: WHOLE_JOB_LABEL }].map((b) => {
                const selected = defaultBikeId === b.id;
                return (
                  <TouchableOpacity
                    key={b.id ?? "job"}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: selected }}
                    onPress={() => setTargetBikeId(b.id)}
                    style={[styles.chip, selected && styles.chipSelected]}
                  >
                    <Text style={[styles.chipText, selected && styles.chipTextSelected]} numberOfLines={1}>
                      {b.name}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>
        )}

        <View style={styles.modeTabs}>
          {(["service", "product", "custom"] as const).map((m) => (
            <TouchableOpacity
              key={m}
              accessibilityRole="tab"
              accessibilityState={{ selected: mode === m }}
              onPress={() => {
                setMode(m);
                setSearch("");
              }}
              style={[styles.modeTab, mode === m && styles.modeTabActive]}
            >
              <Text style={[styles.modeTabText, mode === m && styles.modeTabTextActive]}>
                {m === "service" ? "Service" : m === "product" ? "Part" : "Custom"}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        {mode === "custom" ? (
          <View style={{ gap: spacing[2] }}>
            <TextInput
              value={customName}
              onChangeText={setCustomName}
              placeholder="Describe the work (e.g. True rear wheel)"
              placeholderTextColor={theme.textMuted}
              style={styles.input}
              returnKeyType="next"
            />
            <View style={styles.actionRow}>
              <KeyboardDoneTextInput
                value={customPrice}
                onChangeText={setCustomPrice}
                placeholder="$0.00"
                placeholderTextColor={theme.textMuted}
                keyboardType="decimal-pad"
                accessibilityLabel="Price"
                style={[styles.input, { flex: 1 }]}
              />
              <Button
                title="Add"
                size="sm"
                variant="secondary"
                disabled={!customName.trim() || !customPrice.trim()}
                onPress={addCustom}
              />
            </View>
          </View>
        ) : (
          <>
            <TextInput
              value={search}
              onChangeText={setSearch}
              placeholder={mode === "service" ? "Search services" : "Search parts"}
              placeholderTextColor={theme.textMuted}
              style={styles.input}
              autoCorrect={false}
              clearButtonMode="while-editing"
            />
            <View style={{ marginTop: spacing[2] }}>
              {matches.map((entry) => (
                <TouchableOpacity key={entry.id} onPress={() => addCatalog(entry)} style={styles.matchRow}>
                  <Text style={styles.matchName} numberOfLines={1}>
                    {entry.name}
                  </Text>
                  <Text style={styles.matchPrice}>{formatCurrency(entry.price)}</Text>
                  <Ionicons name="add-circle-outline" size={20} color={colors.amber[600]} />
                </TouchableOpacity>
              ))}
              {matches.length === 0 && (
                <Text style={[styles.muted, { paddingVertical: spacing[1.5] }]}>
                  {mode === "service" ? "No matching services." : "No matching parts."}
                </Text>
              )}
            </View>
          </>
        )}
      </View>

      {items.length > 0 && (
        <View style={styles.draftList}>
          {groups.map((g) => (
            <View key={g.jobBikeId ?? "job"}>
              {g.name && (
                <View style={styles.draftGroupHeading}>
                  <GroupHeading name={g.name} subtotal={g.subtotal} />
                </View>
              )}
              {g.items.map((item) => (
                <View key={item.key} style={styles.draftRow}>
                  <View style={styles.draftRowTop}>
                    <Text style={styles.itemName} numberOfLines={2}>
                      {item.name}
                    </Text>
                    <TouchableOpacity
                      onPress={() => setItems((prev) => prev.filter((i) => i.key !== item.key))}
                      accessibilityLabel={`Remove ${item.name}`}
                      hitSlop={8}
                    >
                      <Ionicons name="close" size={18} color={theme.textMuted} />
                    </TouchableOpacity>
                  </View>
                  <View style={styles.draftControls}>
                    {multiBike && (
                      <TouchableOpacity
                        onPress={() => cycleBike(item)}
                        accessibilityLabel={`Bike for ${item.name}: ${bikeLabel(item.jobBikeId)}. Tap to change.`}
                        style={styles.bikePill}
                      >
                        <Ionicons name="bicycle-outline" size={14} color={theme.textTertiary} />
                        <Text style={styles.bikePillText} numberOfLines={1}>
                          {bikeLabel(item.jobBikeId)}
                        </Text>
                        <Ionicons name="swap-horizontal" size={12} color={theme.textMuted} />
                      </TouchableOpacity>
                    )}
                    <View style={{ flex: 1 }} />
                    <View style={styles.stepper}>
                      <TouchableOpacity
                        onPress={() => update(item.key, { quantity: Math.max(1, item.quantity - 1) })}
                        disabled={item.quantity <= 1}
                        accessibilityLabel={`Fewer ${item.name}`}
                        style={styles.stepperButton}
                      >
                        <Ionicons
                          name="remove"
                          size={16}
                          color={item.quantity <= 1 ? theme.iconMuted : theme.textTertiary}
                        />
                      </TouchableOpacity>
                      <Text style={styles.stepperValue}>{item.quantity}</Text>
                      <TouchableOpacity
                        onPress={() => update(item.key, { quantity: item.quantity + 1 })}
                        accessibilityLabel={`More ${item.name}`}
                        style={styles.stepperButton}
                      >
                        <Ionicons name="add" size={16} color={theme.textTertiary} />
                      </TouchableOpacity>
                    </View>
                    <PriceField
                      value={item.unitPrice}
                      label={`Price for ${item.name}`}
                      onChange={(unitPrice) => update(item.key, { unitPrice })}
                    />
                  </View>
                </View>
              ))}
            </View>
          ))}
          <View style={styles.totalRow}>
            <Text style={styles.totalLabel}>{adding ? "New estimate total" : "Estimate total"}</Text>
            <Text style={styles.total}>{formatCurrency(total)}</Text>
          </View>
        </View>
      )}

      <View>
        <Text style={styles.fieldLabel}>
          Note to the customer <Text style={styles.qty}>(optional)</Text>
        </Text>
        <TextInput
          value={message}
          onChangeText={setMessage}
          multiline
          placeholder="e.g. Your chain is worn past 0.75% and is starting to wear the cassette."
          placeholderTextColor={theme.textMuted}
          style={[styles.input, styles.textArea]}
          textAlignVertical="top"
        />
      </View>

      {!alreadyWaiting && !adding && (
        <View style={styles.switchRow}>
          <View style={{ flex: 1 }}>
            <Text style={styles.body}>
              Move the job to <Text style={{ fontWeight: "600" }}>Waiting on Customer</Text> until they answer
            </Text>
            <Text style={styles.small}>It moves back automatically when they respond.</Text>
          </View>
          <Switch
            value={waitOnCustomer}
            onValueChange={setWaitOnCustomer}
            trackColor={{ true: colors.emerald[500], false: theme.inputBorder }}
          />
        </View>
      )}

      <Button
        title={
          items.length === 0
            ? "Add items to send"
            : `${adding ? "Send update" : "Send estimate"} · ${formatCurrency(total)}`
        }
        size="lg"
        loading={busy}
        disabled={items.length === 0}
        onPress={async () => {
          const ok = await onSend({
            items,
            message,
            waitOnCustomer: alreadyWaiting ? true : waitOnCustomer,
          });
          if (ok) {
            setItems([]);
            setMessage("");
          }
        }}
      />
      {adding && <Button title="Cancel" size="sm" variant="ghost" disabled={busy} onPress={onCancel} />}
    </View>
  );
}

/** Dollar field that keeps the typed text while editing and commits on blur. */
function PriceField({
  value,
  label,
  onChange,
}: {
  value: number;
  label: string;
  onChange: (value: number) => void;
}) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const [text, setText] = useState<string | null>(null);

  return (
    <View style={styles.priceField}>
      <Text style={styles.pricePrefix}>$</Text>
      <KeyboardDoneTextInput
        value={text ?? value.toFixed(2)}
        onFocus={() => setText(value.toFixed(2))}
        onChangeText={setText}
        onBlur={() => {
          const n = parseFloat((text ?? "").replace(/[$,\s]/g, ""));
          if (Number.isFinite(n) && n >= 0) onChange(Math.round(n * 100) / 100);
          setText(null);
        }}
        keyboardType="decimal-pad"
        selectTextOnFocus
        accessibilityLabel={label}
        style={styles.priceInput}
      />
    </View>
  );
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
    root: { gap: spacing[6] },
    loading: { paddingVertical: spacing[8], alignItems: "center" },
    sectionTitle: {
      ...fontSize.sm,
      fontWeight: "700",
      color: theme.textSecondary,
      textTransform: "uppercase",
      letterSpacing: 0.5,
      marginBottom: spacing[2],
    },
    body: { ...fontSize.sm, color: theme.textTertiary },
    small: { ...fontSize.xs, color: theme.textSecondary },
    muted: { ...fontSize.sm, color: theme.textSecondary },
    mutedInline: { color: theme.textSecondary },
    warnText: { color: theme.dark ? colors.amber[300] : colors.amber[800] },
    link: { fontWeight: "600", textDecorationLine: "underline", marginTop: spacing[1] },
    label: {
      ...fontSize.xs,
      fontWeight: "600",
      color: theme.textSecondary,
      letterSpacing: 0.5,
      marginBottom: spacing[1.5],
    },
    fieldLabel: { ...fontSize.sm, fontWeight: "500", color: theme.textTertiary, marginBottom: spacing[1] },

    notice: { borderWidth: 1, borderRadius: borderRadius.lg, padding: spacing[3] },
    noticeText: { ...fontSize.sm },
    noticeOk: {
      backgroundColor: theme.dark ? "rgba(16, 185, 129, 0.1)" : colors.emerald[50],
      borderColor: theme.dark ? "rgba(16, 185, 129, 0.3)" : colors.emerald[200],
    },
    noticeOkText: { color: theme.dark ? colors.emerald[300] : colors.emerald[800] },
    noticeWarn: {
      backgroundColor: theme.dark ? "rgba(245, 158, 11, 0.1)" : colors.amber[50],
      borderColor: theme.dark ? "rgba(245, 158, 11, 0.3)" : colors.amber[200],
    },
    noticeWarnText: { color: theme.dark ? colors.amber[200] : colors.amber[800] },
    noticeError: {
      backgroundColor: theme.dark ? "rgba(239, 68, 68, 0.1)" : colors.red[50],
      borderColor: theme.dark ? "rgba(239, 68, 68, 0.3)" : colors.red[200],
    },
    noticeErrorText: { color: theme.dark ? colors.red[300] : colors.red[700] },

    groupHeading: {
      flexDirection: "row",
      justifyContent: "space-between",
      gap: spacing[2],
      marginBottom: spacing[1],
      paddingHorizontal: spacing[1],
    },
    groupHeadingText: {
      ...fontSize.xs,
      fontWeight: "600",
      color: theme.textTertiary,
      letterSpacing: 0.5,
      flexShrink: 1,
    },

    openCard: { borderWidth: 1, borderRadius: borderRadius.xl, padding: spacing[4] },
    openHeader: { flexDirection: "row", alignItems: "flex-start", gap: spacing[2] },
    openTitle: { ...fontSize.sm, fontWeight: "600" },
    total: { ...fontSize.lg, fontWeight: "700", color: colors.emerald[theme.dark ? 300 : 600] },
    message: {
      ...fontSize.sm,
      color: theme.textTertiary,
      backgroundColor: theme.surface,
      borderRadius: borderRadius.lg,
      paddingHorizontal: spacing[3],
      paddingVertical: spacing[2],
      marginTop: spacing[3],
    },
    itemList: {
      borderWidth: 1,
      borderRadius: borderRadius.lg,
      backgroundColor: theme.surface,
      overflow: "hidden",
    },
    openRow: { paddingHorizontal: spacing[3], paddingVertical: spacing[2.5], gap: spacing[2] },
    openRowTop: { flexDirection: "row", alignItems: "center", gap: spacing[2] },
    itemName: { ...fontSize.sm, color: theme.textHeading, flex: 1 },
    qty: { color: theme.textMuted, fontWeight: "400" },
    amount: { ...fontSize.sm, color: theme.textTertiary, fontVariant: ["tabular-nums"] },
    segment: {
      flexDirection: "row",
      borderWidth: 1,
      borderColor: theme.surfaceBorder,
      borderRadius: borderRadius.lg,
      overflow: "hidden",
    },
    segmentButton: { flex: 1, paddingVertical: spacing[2], alignItems: "center" },
    segmentText: { ...fontSize.sm, fontWeight: "600", color: theme.textTertiary },
    actionRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing[2] },
    withdraw: { paddingHorizontal: spacing[3], paddingVertical: spacing[1.5] },
    withdrawText: { ...fontSize.sm, fontWeight: "500", color: theme.dark ? colors.red[300] : colors.red[600] },

    pastCard: {
      borderWidth: 1,
      borderColor: theme.surfaceBorder,
      borderRadius: borderRadius.xl,
      backgroundColor: theme.surface,
      padding: spacing[4],
    },
    pastTitle: { ...fontSize.sm, fontWeight: "600", color: theme.textHeading },
    quote: {
      ...fontSize.sm,
      color: theme.textTertiary,
      backgroundColor: theme.subtleBg,
      borderRadius: borderRadius.lg,
      paddingHorizontal: spacing[3],
      paddingVertical: spacing[2],
      marginTop: spacing[2],
    },
    pastRow: { flexDirection: "row", alignItems: "center", gap: spacing[2] },
    pastItemName: { ...fontSize.sm, color: theme.textTertiary, flex: 1 },
    badge: {
      borderWidth: 1,
      borderRadius: borderRadius.full,
      paddingHorizontal: spacing[2],
      paddingVertical: 1,
    },
    badgeText: { ...fontSize.xs, fontWeight: "600" },
    badgeApproved: {
      backgroundColor: theme.dark ? "rgba(16, 185, 129, 0.1)" : colors.emerald[50],
      borderColor: theme.dark ? "rgba(16, 185, 129, 0.3)" : colors.emerald[200],
    },
    badgeApprovedText: { color: theme.dark ? colors.emerald[300] : colors.emerald[700] },
    badgeDeclined: {
      backgroundColor: theme.dark ? "rgba(239, 68, 68, 0.1)" : colors.red[50],
      borderColor: theme.dark ? "rgba(239, 68, 68, 0.3)" : colors.red[200],
    },
    badgeDeclinedText: { color: theme.dark ? colors.red[300] : colors.red[700] },
    badgePending: { backgroundColor: theme.subtleBg, borderColor: theme.surfaceBorder },
    badgePendingText: { color: theme.textSecondary },

    panel: {
      borderWidth: 1,
      borderColor: theme.surfaceBorder,
      borderRadius: borderRadius.xl,
      backgroundColor: theme.surface,
      padding: spacing[3],
    },
    chips: { flexDirection: "row", flexWrap: "wrap", gap: spacing[1.5] },
    chip: {
      borderWidth: 1,
      borderColor: theme.inputBorder,
      borderRadius: borderRadius.full,
      paddingHorizontal: spacing[3],
      paddingVertical: spacing[1],
      maxWidth: "100%",
    },
    chipSelected: { backgroundColor: colors.emerald[600], borderColor: colors.emerald[600] },
    chipText: { ...fontSize.sm, fontWeight: "500", color: theme.textTertiary },
    chipTextSelected: { color: colors.white },
    modeTabs: {
      flexDirection: "row",
      borderWidth: 1,
      borderColor: theme.surfaceBorder,
      borderRadius: borderRadius.lg,
      padding: 2,
      marginBottom: spacing[3],
    },
    modeTab: { flex: 1, alignItems: "center", paddingVertical: spacing[1.5], borderRadius: borderRadius.md },
    modeTabActive: { backgroundColor: theme.dark ? colors.slate[600] : colors.slate[900] },
    modeTabText: { ...fontSize.sm, fontWeight: "500", color: theme.textTertiary },
    modeTabTextActive: { color: colors.white },
    input: {
      ...fontSize.sm,
      borderWidth: 1,
      borderColor: theme.inputBorder,
      backgroundColor: theme.inputBg,
      color: theme.inputText,
      borderRadius: borderRadius.lg,
      paddingHorizontal: spacing[3],
      paddingVertical: spacing[2.5],
    },
    textArea: { minHeight: 88 },
    matchRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: spacing[2],
      paddingVertical: spacing[2],
      paddingHorizontal: spacing[1],
    },
    matchName: { ...fontSize.sm, color: theme.textTertiary, flex: 1 },
    matchPrice: { ...fontSize.sm, color: theme.textSecondary, fontVariant: ["tabular-nums"] },

    draftList: {
      borderWidth: 1,
      borderColor: theme.surfaceBorder,
      borderRadius: borderRadius.xl,
      backgroundColor: theme.surface,
      overflow: "hidden",
    },
    draftGroupHeading: {
      backgroundColor: theme.subtleBg,
      paddingHorizontal: spacing[2],
      paddingTop: spacing[1.5],
      paddingBottom: spacing[0.5],
    },
    draftRow: {
      paddingHorizontal: spacing[3],
      paddingVertical: spacing[2.5],
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.surfaceBorder,
      gap: spacing[2],
    },
    draftRowTop: { flexDirection: "row", alignItems: "flex-start", gap: spacing[2] },
    draftControls: { flexDirection: "row", alignItems: "center", gap: spacing[2] },
    bikePill: {
      flexDirection: "row",
      alignItems: "center",
      gap: spacing[1],
      borderWidth: 1,
      borderColor: theme.inputBorder,
      borderRadius: borderRadius.full,
      paddingHorizontal: spacing[2],
      paddingVertical: spacing[1],
      maxWidth: 150,
      flexShrink: 1,
    },
    bikePillText: { ...fontSize.xs, color: theme.textTertiary, flexShrink: 1 },
    stepper: {
      flexDirection: "row",
      alignItems: "center",
      borderWidth: 1,
      borderColor: theme.inputBorder,
      borderRadius: borderRadius.lg,
    },
    stepperButton: { paddingHorizontal: spacing[2], paddingVertical: spacing[1.5] },
    stepperValue: {
      ...fontSize.sm,
      minWidth: 20,
      textAlign: "center",
      color: theme.text,
      fontVariant: ["tabular-nums"],
    },
    priceField: {
      flexDirection: "row",
      alignItems: "center",
      borderWidth: 1,
      borderColor: theme.inputBorder,
      backgroundColor: theme.inputBg,
      borderRadius: borderRadius.lg,
      paddingLeft: spacing[2],
      width: 96,
    },
    pricePrefix: { ...fontSize.sm, color: theme.textMuted },
    priceInput: {
      ...fontSize.sm,
      flex: 1,
      color: theme.inputText,
      textAlign: "right",
      paddingVertical: spacing[1.5],
      paddingRight: spacing[2],
      paddingLeft: spacing[1],
    },
    totalRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingHorizontal: spacing[3],
      paddingVertical: spacing[2.5],
    },
    totalLabel: { ...fontSize.sm, fontWeight: "600", color: theme.textTertiary },
    switchRow: { flexDirection: "row", alignItems: "center", gap: spacing[3] },
  });
}
