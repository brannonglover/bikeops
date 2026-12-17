import { useState, useEffect, useMemo, useCallback } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  View,
  Text,
  TouchableOpacity,
  Alert,
  StyleSheet,
  Image,
  TextInput,
  Modal,
  Pressable,
  Linking,
  FlatList,
  KeyboardAvoidingView,
  Keyboard,
  Platform,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import { api, resolveUrl } from "@/lib/api";
// import { TapToPaySheet } from "@/components/jobs/TapToPaySheet";
import {
  type Job,
  type JobBike,
  type JobService,
  type JobProduct,
  type Service,
  type Product,
} from "@/lib/types";
import { colors, spacing, fontSize, borderRadius } from "@/lib/theme";
import { useTheme } from "@/lib/ThemeContext";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { KeyboardDoneTextInput } from "@/components/ui/KeyboardDoneTextInput";
import { formatCurrency } from "@/lib/format";
import { computeJobTotals, getJobPaymentSummary } from "@/lib/job-payments";
import { TotalsBreakdown } from "@/components/jobs/TotalsBreakdown";
import {
  enrichJobFromCatalogs,
  enrichJobService,
  getJobProductDisplayName,
  getJobServiceDisplayName,
} from "@/lib/job-line-items";

interface InvoiceTabProps {
  job: Job;
  onJobUpdated: (job: Job) => void;
}

const IOS_PICKER_DISMISS_DELAY_MS = 260;

function waitForPickerDismiss() {
  if (Platform.OS !== "ios") return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, IOS_PICKER_DISMISS_DELAY_MS));
}

function currencyInputValue(amount: number): string {
  return Number.isFinite(amount) ? amount.toFixed(2) : "0.00";
}

function parseCurrencyInput(value: string): number {
  const parsed = Number.parseFloat(value.replace(/[$,\s]/g, ""));
  return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : Number.NaN;
}

function catalogPrice(value: string | number | undefined): number {
  return typeof value === "string" ? parseFloat(value) : Number(value ?? 0);
}

export function InvoiceTab({ job, onJobUpdated }: InvoiceTabProps) {
  const { theme } = useTheme();
  const [adding, setAdding] = useState(false);
  const [addingProduct, setAddingProduct] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [removingProduct, setRemovingProduct] = useState<string | null>(null);
  const [updatingQty, setUpdatingQty] = useState<string | null>(null);
  const [updatingPrice, setUpdatingPrice] = useState<string | null>(null);
  const [updatingProductPrice, setUpdatingProductPrice] = useState<string | null>(null);
  const [updatingServiceBike, setUpdatingServiceBike] = useState<string | null>(null);
  const [updatingProductBike, setUpdatingProductBike] = useState<string | null>(null);

  const [collapsedBikes, setCollapsedBikes] = useState<Set<string>>(new Set());

  const toggleBikeSection = useCallback((key: string) => {
    setCollapsedBikes((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }, []);

  const [showServicePicker, setShowServicePicker] = useState(false);
  const [showProductPicker, setShowProductPicker] = useState(false);
  const [serviceSearch, setServiceSearch] = useState("");
  const [productSearch, setProductSearch] = useState("");

  const [editingPriceId, setEditingPriceId] = useState<string | null>(null);
  const [editingPriceValue, setEditingPriceValue] = useState("");
  const [editingProductPriceId, setEditingProductPriceId] = useState<string | null>(null);
  const [editingProductPriceValue, setEditingProductPriceValue] = useState("");

  const [recordingCash, setRecordingCash] = useState(false);
  const [showCashConfirm, setShowCashConfirm] = useState(false);
  const [cashAmountInput, setCashAmountInput] = useState("");
  // const [showTapToPay, setShowTapToPay] = useState(false);
  const [resending, setResending] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  const { data: services = [] } = useQuery({
    queryKey: ["services"],
    queryFn: async () => {
      const { data } = await api.get<Service[]>("/api/services");
      return data;
    },
    select: (data) =>
      data.map((s) => ({
        id: s.id,
        name: s.name,
        price: catalogPrice(s.price),
        description: s.description,
        slug: s.slug,
        isSystem: s.isSystem,
      })),
  });

  const { data: products = [], refetch: refetchProducts } = useQuery({
    queryKey: ["products"],
    queryFn: async () => {
      const { data } = await api.get<Product[]>("/api/products");
      return data;
    },
    select: (data) =>
      data.map((p) => ({
        id: p.id,
        name: p.name,
        price: catalogPrice(p.price),
        description: p.description,
        supplier: p.supplier,
        stockQuantity: p.stockQuantity,
      })),
  });

  const jobServices: JobService[] = job.jobServices ?? [];
  const jobProductsList: JobProduct[] = job.jobProducts ?? [];

  const jobBikesList = job.jobBikes ?? [];
  const isMultiBike = jobBikesList.length > 1;

  const attachedServiceIds = useMemo(
    () =>
      new Set(
        jobServices
          .map((js) => js.serviceId)
          .filter((id): id is string => Boolean(id))
      ),
    [jobServices]
  );
  const attachedProductIds = useMemo(
    () => new Set(jobProductsList.map((jp) => jp.productId)),
    [jobProductsList]
  );

  const canAddCatalogService = useCallback(
    (serviceId: string) => {
      if (!isMultiBike) {
        return !attachedServiceIds.has(serviceId);
      }
      return true;
    },
    [isMultiBike, attachedServiceIds]
  );

  const defaultJobBikeIdForCatalogService = useCallback(
    (serviceId: string): string | undefined => {
      if (!isMultiBike) return undefined;
      const bike = jobBikesList.find(
        (b) =>
          !jobServices.some(
            (js) => js.serviceId === serviceId && js.jobBikeId === b.id
          )
      );
      return bike?.id;
    },
    [isMultiBike, jobBikesList, jobServices]
  );

  const filteredServices = useMemo(() => {
    const q = serviceSearch.trim().toLowerCase();
    return q
      ? services.filter((s) => s.name.toLowerCase().includes(q))
      : services;
  }, [services, serviceSearch]);

  const filteredProducts = useMemo(() => {
    const q = productSearch.trim().toLowerCase();
    if (!q) return products;
    return products.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        (p.description?.toLowerCase().includes(q) ?? false) ||
        (p.supplier?.toLowerCase().includes(q) ?? false)
    );
  }, [products, productSearch]);

  const totals = computeJobTotals({
    ...job,
    jobServices,
    jobProducts: jobProductsList,
  });
  const total = totals.total;
  const grossPaid =
    typeof job.totalPaid === "number" && Number.isFinite(job.totalPaid)
      ? job.totalPaid
      : 0;
  const paymentSummary = getJobPaymentSummary({
    currentStatus: job.paymentStatus,
    subtotal: total,
    totalPaid: grossPaid,
  });
  const paidTowardTotal = Math.min(paymentSummary.totalPaid, total);
  const remaining = paymentSummary.remaining;
  const remainingCents = Math.round(remaining * 100);
  const cashAmount = parseCurrencyInput(cashAmountInput);
  const cashAmountCents = Number.isFinite(cashAmount)
    ? Math.round(cashAmount * 100)
    : 0;
  const canRecordCash =
    cashAmountCents > 0 && cashAmountCents <= remainingCents && !recordingCash;

  interface BikeGroup {
    key: string;
    bike: JobBike | null;
    services: JobService[];
    products: JobProduct[];
  }

  const itemsByBike = useMemo((): BikeGroup[] => {
    const bikes = (job.jobBikes ?? []).slice().sort((a, b) => a.sortOrder - b.sortOrder);
    if (bikes.length === 0) return [];

    const isMultiBike = bikes.length > 1;

    if (!isMultiBike) {
      return [{ key: bikes[0].id, bike: bikes[0], services: jobServices, products: jobProductsList }];
    }

    const bikeMap = new Map<string, BikeGroup>();
    for (const b of bikes) {
      bikeMap.set(b.id, { key: b.id, bike: b, services: [], products: [] });
    }
    const unassigned: BikeGroup = { key: "__all__", bike: null, services: [], products: [] };

    for (const js of jobServices) {
      if (js.jobBikeId && bikeMap.has(js.jobBikeId)) {
        bikeMap.get(js.jobBikeId)!.services.push(js);
      } else {
        unassigned.services.push(js);
      }
    }
    for (const jp of jobProductsList) {
      if (jp.jobBikeId && bikeMap.has(jp.jobBikeId)) {
        bikeMap.get(jp.jobBikeId)!.products.push(jp);
      } else {
        unassigned.products.push(jp);
      }
    }

    const groups: BikeGroup[] = bikes.map((b) => bikeMap.get(b.id)!);
    if (unassigned.services.length > 0 || unassigned.products.length > 0) {
      groups.push(unassigned);
    }
    return groups;
  }, [job.jobBikes, jobServices, jobProductsList]);

  const refetchJob = useCallback(async () => {
    const { data } = await api.get<Job>(`/api/jobs/${job.id}`);
    onJobUpdated(enrichJobFromCatalogs(data, services, products));
  }, [job.id, onJobUpdated, services, products]);

  const closeServicePicker = useCallback(() => {
    Keyboard.dismiss();
    setShowServicePicker(false);
    setServiceSearch("");
  }, []);

  const closeProductPicker = useCallback(() => {
    Keyboard.dismiss();
    setShowProductPicker(false);
    setProductSearch("");
  }, []);

  const handleAddService = useCallback(
    async (serviceId: string) => {
      closeServicePicker();
      setAdding(true);
      try {
        await waitForPickerDismiss();
        const jobBikeId = defaultJobBikeIdForCatalogService(serviceId);
        const res = await api.post<JobService>(`/api/jobs/${job.id}/services`, {
          serviceId,
          ...(jobBikeId ? { jobBikeId } : {}),
        });
        if (res.response.ok) {
          const created = enrichJobService(res.data, services);
          onJobUpdated(
            enrichJobFromCatalogs(
              {
                ...job,
                jobServices: [...(job.jobServices ?? []), created],
              },
              services,
              products
            )
          );
          await refetchJob();
        }
      } finally {
        setAdding(false);
      }
    },
    [
      closeServicePicker,
      defaultJobBikeIdForCatalogService,
      job,
      onJobUpdated,
      services,
      products,
      refetchJob,
    ]
  );

  const handleAddCustomService = useCallback(
    async (name: string) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      closeServicePicker();
      setAdding(true);
      try {
        await waitForPickerDismiss();
        const res = await api.post(`/api/jobs/${job.id}/services`, {
          customServiceName: trimmed,
          unitPrice: 0,
        });
        if (res.response.ok) await refetchJob();
      } finally {
        setAdding(false);
      }
    },
    [closeServicePicker, job.id, refetchJob]
  );

  const handleRemoveService = useCallback(
    async (jobServiceId: string) => {
      setRemoving(jobServiceId);
      try {
        const res = await api.delete(
          `/api/jobs/${job.id}/services?jobServiceId=${encodeURIComponent(jobServiceId)}`
        );
        if (res.response.ok) await refetchJob();
      } finally {
        setRemoving(null);
      }
    },
    [job.id, refetchJob]
  );

  const adjustServiceQuantity = useCallback(
    async (jobServiceId: string, quantity: number) => {
      if (quantity < 1) return;
      setUpdatingQty(jobServiceId);
      try {
        const res = await api.patch(`/api/jobs/${job.id}/services`, {
          jobServiceId,
          quantity,
        });
        if (res.response.ok) await refetchJob();
      } finally {
        setUpdatingQty(null);
      }
    },
    [job.id, refetchJob]
  );

  const adjustProductQuantity = useCallback(
    async (jobProductId: string, quantity: number) => {
      if (quantity < 1) return;
      setUpdatingQty(jobProductId);
      try {
        const res = await api.patch(`/api/jobs/${job.id}/products`, {
          jobProductId,
          quantity,
        });
        if (res.response.ok) await refetchJob();
      } finally {
        setUpdatingQty(null);
      }
    },
    [job.id, refetchJob]
  );

  const updateServiceUnitPrice = useCallback(
    async (jobServiceId: string, unitPrice: number) => {
      setUpdatingPrice(jobServiceId);
      try {
        const res = await api.patch(`/api/jobs/${job.id}/services`, {
          jobServiceId,
          unitPrice,
        });
        if (res.response.ok) await refetchJob();
      } finally {
        setUpdatingPrice(null);
      }
    },
    [job.id, refetchJob]
  );

  const updateProductUnitPrice = useCallback(
    async (jobProductId: string, unitPrice: number) => {
      setUpdatingProductPrice(jobProductId);
      try {
        const res = await api.patch(`/api/jobs/${job.id}/products`, {
          jobProductId,
          unitPrice,
        });
        if (res.response.ok) await refetchJob();
      } finally {
        setUpdatingProductPrice(null);
      }
    },
    [job.id, refetchJob]
  );

  const assignServiceBike = useCallback(
    async (jobServiceId: string, jobBikeId: string | null) => {
      setUpdatingServiceBike(jobServiceId);
      try {
        const res = await api.patch(`/api/jobs/${job.id}/services`, {
          jobServiceId,
          jobBikeId,
        });
        if (res.response.ok) await refetchJob();
      } finally {
        setUpdatingServiceBike(null);
      }
    },
    [job.id, refetchJob]
  );

  const assignProductBike = useCallback(
    async (jobProductId: string, jobBikeId: string | null) => {
      setUpdatingProductBike(jobProductId);
      try {
        const res = await api.patch(`/api/jobs/${job.id}/products`, {
          jobProductId,
          jobBikeId,
        });
        if (res.response.ok) await refetchJob();
      } finally {
        setUpdatingProductBike(null);
      }
    },
    [job.id, refetchJob]
  );

  const handleAddProduct = useCallback(
    async (productId: string) => {
      closeProductPicker();
      setAddingProduct(true);
      try {
        await waitForPickerDismiss();
        const res = await api.post(`/api/jobs/${job.id}/products`, { productId });
        if (res.response.ok) await refetchJob();
      } finally {
        setAddingProduct(false);
      }
    },
    [closeProductPicker, job.id, refetchJob]
  );

  const handleRemoveProduct = useCallback(
    async (jobProductId: string) => {
      setRemovingProduct(jobProductId);
      try {
        const res = await api.delete(
          `/api/jobs/${job.id}/products?jobProductId=${encodeURIComponent(jobProductId)}`
        );
        if (res.response.ok) await refetchJob();
      } finally {
        setRemovingProduct(null);
      }
    },
    [job.id, refetchJob]
  );

  const openCashModal = useCallback(() => {
    setCashAmountInput(currencyInputValue(remaining));
    setShowCashConfirm(true);
  }, [remaining]);

  const closeCashModal = useCallback(() => {
    if (recordingCash) return;
    setShowCashConfirm(false);
    setCashAmountInput("");
  }, [recordingCash]);

  const handleRecordCash = useCallback(async () => {
    if (!canRecordCash) {
      Alert.alert(
        "Check amount",
        `Enter a cash amount between $0.01 and ${formatCurrency(remaining)}.`
      );
      return;
    }

    setRecordingCash(true);
    try {
      const res = await api.post(`/api/jobs/${job.id}/payments/record-cash`, {
        amount: cashAmount,
      });
      if (res.response.ok) {
        await refetchJob();
        setShowCashConfirm(false);
        setCashAmountInput("");
      } else {
        const errData = res.data as { error?: string };
        Alert.alert("Error", errData?.error ?? "Failed to record cash payment");
      }
    } catch (e) {
      Alert.alert("Error", "Failed to record cash payment");
    } finally {
      setRecordingCash(false);
    }
  }, [canRecordCash, cashAmount, job.id, refetchJob, remaining]);

  const handleResendReceipt = useCallback(async () => {
    setResending(true);
    try {
      const res = await api.post(`/api/jobs/${job.id}/payments/resend-receipt`);
      if (res.response.ok) {
        Alert.alert("Receipt Sent", "Check inbox and spam folder.");
      } else {
        const errData = res.data as { error?: string };
        Alert.alert("Error", errData?.error ?? "Failed to send receipt");
      }
    } catch {
      Alert.alert("Error", "Failed to send receipt");
    } finally {
      setResending(false);
    }
  }, [job.id]);

  const handlePayOnline = useCallback(() => {
    Linking.openURL(resolveUrl(`/pay/${job.id}`));
  }, [job.id]);

  const handleCopyPaymentLink = useCallback(async () => {
    await Clipboard.setStringAsync(resolveUrl(`/pay/${job.id}`));
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 2000);
  }, [job.id]);

  const handlePriceBlur = useCallback(
    (jsId: string, currentPrice: number) => {
      setEditingPriceId(null);
      const next = parseFloat(editingPriceValue);
      if (!Number.isFinite(next) || next < 0) return;
      const rounded = Math.round(next * 100) / 100;
      const current = Math.round(currentPrice * 100) / 100;
      if (rounded === current) return;
      updateServiceUnitPrice(jsId, rounded);
    },
    [editingPriceValue, updateServiceUnitPrice]
  );

  const handleProductPriceBlur = useCallback(
    (jpId: string, currentPrice: number) => {
      setEditingProductPriceId(null);
      const next = parseFloat(editingProductPriceValue);
      if (!Number.isFinite(next) || next < 0) return;
      const rounded = Math.round(next * 100) / 100;
      const current = Math.round(currentPrice * 100) / 100;
      if (rounded === current) return;
      updateProductUnitPrice(jpId, rounded);
    },
    [editingProductPriceValue, updateProductUnitPrice]
  );

  const styles = useMemo(
    () =>
      StyleSheet.create({
        bikesSection: {
          gap: spacing[2],
          paddingBottom: spacing[3],
          borderBottomWidth: 1,
          borderBottomColor: theme.surfaceBorder,
          marginBottom: spacing[3],
        },
        bikeChip: {
          flexDirection: "row",
          alignItems: "center",
          gap: spacing[2],
          borderWidth: 1,
          borderColor: theme.surfaceBorder,
          backgroundColor: theme.surface,
          borderRadius: borderRadius.lg,
          paddingHorizontal: spacing[3],
          paddingVertical: spacing[2],
        },
        bikeImage: {
          width: 40,
          height: 40,
          borderRadius: borderRadius.md,
          backgroundColor: theme.placeholderBg,
        },
        bikePlaceholder: {
          width: 40,
          height: 40,
          borderRadius: borderRadius.md,
          backgroundColor: theme.placeholderBg,
          justifyContent: "center",
          alignItems: "center",
        },
        bikeText: {
          ...fontSize.sm,
          fontWeight: "500",
          color: theme.text,
          flex: 1,
        },
        bikeType: {
          ...fontSize.xs,
          color: theme.textSecondary,
        },
        sectionTitle: {
          ...fontSize.sm,
          fontWeight: "700",
          color: theme.textSecondary,
          textTransform: "uppercase",
          letterSpacing: 0.5,
          marginBottom: spacing[2],
        },
        lineItem: {
          borderWidth: 1,
          borderColor: theme.surfaceBorder,
          borderRadius: borderRadius.lg,
          marginBottom: spacing[2],
          overflow: "hidden",
        },
        lineItemTop: {
          flexDirection: "row",
          alignItems: "center",
          gap: spacing[2],
          paddingVertical: spacing[2.5],
          paddingHorizontal: spacing[3],
        },
        typeBadge: {
          paddingHorizontal: spacing[1.5],
          paddingVertical: 2,
          borderRadius: borderRadius.sm,
          flexShrink: 0,
        },
        typeBadgeService: {
          backgroundColor: colors.purple[50],
        },
        typeBadgeProduct: {
          backgroundColor: colors.blue[50],
        },
        typeBadgeText: {
          fontSize: 10,
          fontWeight: "700",
          textTransform: "uppercase",
          letterSpacing: 0.5,
        },
        typeBadgeServiceText: {
          color: colors.purple[600],
        },
        typeBadgeProductText: {
          color: colors.blue[600],
        },
        lineItemName: {
          ...fontSize.sm,
          fontWeight: "600",
          color: theme.text,
          flex: 1,
        },
        removeButton: {
          padding: spacing[1],
          flexShrink: 0,
        },
        lineItemBottom: {
          borderTopWidth: 1,
          borderTopColor: theme.surfaceBorder,
          backgroundColor: theme.subtleBg,
          paddingHorizontal: spacing[3],
          paddingVertical: spacing[2],
          gap: spacing[2],
        },
        lineItemRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        },
        lineItemRowLabel: {
          ...fontSize.xs,
          color: theme.textSecondary,
          fontWeight: "500",
        },
        lineItemRowValue: {
          ...fontSize.sm,
          color: theme.text,
          fontVariant: ["tabular-nums"],
        },
        qtyControl: {
          flexDirection: "row",
          alignItems: "center",
          borderWidth: 1,
          borderColor: theme.surfaceBorder,
          borderRadius: borderRadius.md,
          backgroundColor: theme.surface,
        },
        qtyButton: {
          paddingHorizontal: spacing[2.5],
          paddingVertical: spacing[1],
        },
        qtyButtonDisabled: {
          opacity: 0.4,
        },
        qtyButtonText: {
          fontSize: 16,
          lineHeight: 20,
          color: theme.textSecondary,
          fontWeight: "500",
        },
        qtyValue: {
          ...fontSize.sm,
          color: theme.text,
          fontVariant: ["tabular-nums"],
          minWidth: 28,
          textAlign: "center",
          fontWeight: "600",
        },
        priceRowRight: {
          flexDirection: "row",
          alignItems: "center",
          gap: spacing[3],
        },
        unitPriceText: {
          ...fontSize.sm,
          color: theme.textSecondary,
          fontVariant: ["tabular-nums"],
        },
        editablePriceTap: {
          flexDirection: "row",
          alignItems: "center",
          gap: spacing[1],
          borderBottomWidth: 1,
          borderBottomColor: theme.textMuted,
          paddingBottom: 1,
        },
        lineTotalText: {
          ...fontSize.sm,
          fontWeight: "700",
          color: theme.text,
          fontVariant: ["tabular-nums"],
          minWidth: 60,
          textAlign: "right",
        },
        notesRow: {
          flexDirection: "row",
          alignItems: "flex-start",
          gap: spacing[1.5],
          paddingTop: spacing[1],
          borderTopWidth: 1,
          borderTopColor: theme.surfaceBorder,
        },
        notesText: {
          ...fontSize.xs,
          color: theme.textSecondary,
          flex: 1,
          lineHeight: 16,
        },
        priceInput: {
          ...fontSize.sm,
          color: theme.text,
          borderWidth: 1,
          borderColor: theme.inputBorder,
          backgroundColor: theme.inputBg,
          borderRadius: borderRadius.md,
          paddingHorizontal: spacing[2],
          paddingVertical: spacing[1],
          width: 90,
          textAlign: "right",
          fontVariant: ["tabular-nums"],
        },
        emptyText: {
          ...fontSize.sm,
          color: theme.textSecondary,
          marginBottom: spacing[3],
        },
        addButtons: {
          flexDirection: "row",
          gap: spacing[2],
          paddingTop: spacing[1],
          borderTopWidth: 1,
          borderTopColor: theme.surfaceBorder,
        },
        addButton: {
          flex: 1,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: spacing[1],
          paddingVertical: spacing[2],
          paddingHorizontal: spacing[3],
          borderWidth: 1,
          borderColor: theme.inputBorder,
          borderRadius: borderRadius.lg,
          backgroundColor: theme.surface,
        },
        addButtonText: {
          ...fontSize.sm,
          color: theme.text,
        },
        totalRow: {
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
          paddingTop: spacing[4],
          marginTop: spacing[4],
          borderTopWidth: 2,
          borderTopColor: theme.surfaceBorder,
        },
        totalLabel: {
          ...fontSize.base,
          fontWeight: "700",
          color: theme.text,
        },
        totalAmount: {
          ...fontSize.xl,
          fontWeight: "700",
          color: theme.text,
          fontVariant: ["tabular-nums"],
        },
        paymentSummary: {
          marginTop: spacing[2],
          gap: spacing[1.5],
        },
        paymentSummaryRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: spacing[3],
        },
        paymentSummaryLabel: {
          ...fontSize.sm,
          fontWeight: "600",
          color: theme.textSecondary,
        },
        paymentSummaryValue: {
          ...fontSize.sm,
          fontWeight: "600",
          color: theme.text,
          fontVariant: ["tabular-nums"],
        },
        remainingRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: spacing[3],
          paddingTop: spacing[2],
          marginTop: spacing[1],
          borderTopWidth: 1,
          borderTopColor: theme.surfaceBorder,
        },
        remainingLabel: {
          ...fontSize.sm,
          fontWeight: "700",
          color: theme.text,
        },
        remainingValue: {
          ...fontSize.sm,
          fontWeight: "700",
          color: theme.text,
          fontVariant: ["tabular-nums"],
        },
        remainingValueDue: {
          color: colors.amber[700],
        },
        paidBlock: {
          flexDirection: "row",
          alignItems: "center",
          gap: spacing[2],
          backgroundColor: colors.emerald[50],
          paddingHorizontal: spacing[3],
          paddingVertical: spacing[2],
          borderRadius: borderRadius.lg,
          marginTop: spacing[3],
        },
        paidText: {
          ...fontSize.sm,
          fontWeight: "600",
          color: colors.emerald[700],
        },
        resendRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: spacing[2],
          marginTop: spacing[2],
        },
        resendText: {
          ...fontSize.sm,
          color: theme.textSecondary,
          textDecorationLine: "underline",
        },
        resendHint: {
          ...fontSize.xs,
          color: theme.textMuted,
        },
        noEmailHint: {
          ...fontSize.xs,
          color: colors.amber[600],
          marginTop: spacing[2],
        },
        paymentActions: {
          gap: spacing[2],
          marginTop: spacing[3],
        },
        paymentRow: {
          flexDirection: "row",
          gap: spacing[2],
        },
        payOnlineButton: {
          flex: 1,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: spacing[2],
          backgroundColor: colors.emerald[600],
          paddingVertical: spacing[2.5],
          paddingHorizontal: spacing[3],
          borderRadius: borderRadius.lg,
          minHeight: 44,
        },
        payOnlineText: {
          ...fontSize.sm,
          fontWeight: "600",
          color: colors.white,
        },
        cashButton: {
          flex: 1,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: spacing[2],
          borderWidth: 1,
          borderColor: colors.emerald[300],
          backgroundColor: colors.emerald[50],
          paddingVertical: spacing[2.5],
          paddingHorizontal: spacing[3],
          borderRadius: borderRadius.lg,
          minHeight: 44,
        },
        cashButtonText: {
          ...fontSize.sm,
          fontWeight: "600",
          color: colors.emerald[800],
        },
        tapToPayButton: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: spacing[2],
          backgroundColor: colors.blue[600],
          paddingVertical: spacing[2.5],
          paddingHorizontal: spacing[3],
          borderRadius: borderRadius.lg,
          minHeight: 44,
        },
        tapToPayText: {
          ...fontSize.sm,
          fontWeight: "600",
          color: colors.white,
        },
        copyLinkButton: {
          flexDirection: "row",
          alignItems: "center",
          gap: spacing[2],
          alignSelf: "flex-start",
        },
        copyLinkText: {
          ...fontSize.sm,
          color: theme.textSecondary,
        },
        pickerBackdrop: {
          flex: 1,
          backgroundColor: "rgba(0,0,0,0.5)",
          justifyContent: "flex-end",
        },
        pickerSheet: {
          backgroundColor: theme.surface,
          borderTopLeftRadius: borderRadius["2xl"],
          borderTopRightRadius: borderRadius["2xl"],
          maxHeight: "70%",
          paddingBottom: spacing[8],
        },
        pickerHandle: {
          width: 36,
          height: 4,
          borderRadius: 2,
          backgroundColor: theme.surfaceBorder,
          alignSelf: "center",
          marginTop: spacing[2],
          marginBottom: spacing[2],
        },
        pickerTitle: {
          ...fontSize.base,
          fontWeight: "700",
          color: theme.textHeading,
          paddingHorizontal: spacing[4],
          marginBottom: spacing[2],
        },
        pickerSearch: {
          ...fontSize.sm,
          color: theme.text,
          borderWidth: 1,
          borderColor: theme.inputBorder,
          backgroundColor: theme.inputBg,
          borderRadius: borderRadius.lg,
          paddingHorizontal: spacing[3],
          paddingVertical: spacing[2],
          marginHorizontal: spacing[4],
          marginBottom: spacing[2],
        },
        pickerItem: {
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
          paddingVertical: spacing[3],
          paddingHorizontal: spacing[4],
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: theme.surfaceBorder,
        },
        pickerItemInfo: {
          flex: 1,
          gap: 2,
        },
        pickerItemName: {
          ...fontSize.sm,
          fontWeight: "500",
          color: theme.text,
        },
        pickerItemMeta: {
          ...fontSize.xs,
          color: theme.textMuted,
        },
        pickerItemPrice: {
          ...fontSize.xs,
          color: theme.textSecondary,
          fontVariant: ["tabular-nums"],
        },
        pickerItemDisabled: {
          opacity: 0.45,
        },
        pickerItemNameDisabled: {
          color: theme.textMuted,
        },
        pickerItemHint: {
          ...fontSize.xs,
          color: theme.textMuted,
        },
        customServiceOption: {
          flexDirection: "row",
          alignItems: "center",
          gap: spacing[2],
          paddingVertical: spacing[3],
          paddingHorizontal: spacing[4],
        },
        customServiceText: {
          ...fontSize.sm,
          color: colors.purple[600],
          fontWeight: "500",
        },
        pickerEmpty: {
          ...fontSize.sm,
          color: theme.textMuted,
          paddingVertical: spacing[4],
          paddingHorizontal: spacing[4],
          textAlign: "center",
        },
        cashModalBackdrop: {
          flex: 1,
          backgroundColor: "rgba(0,0,0,0.5)",
          justifyContent: "center",
          alignItems: "center",
          padding: spacing[4],
        },
        cashModalSheet: {
          width: "100%",
          maxWidth: 360,
          backgroundColor: theme.surface,
          borderRadius: borderRadius.xl,
          padding: spacing[5],
          gap: spacing[3],
        },
        cashModalHeader: {
          flexDirection: "row",
          alignItems: "center",
          gap: spacing[3],
        },
        cashModalIcon: {
          width: 40,
          height: 40,
          borderRadius: borderRadius.full,
          backgroundColor: colors.emerald[100],
          justifyContent: "center",
          alignItems: "center",
        },
        cashModalTitle: {
          ...fontSize.lg,
          fontWeight: "700",
          color: theme.textHeading,
        },
        cashModalDesc: {
          ...fontSize.sm,
          color: theme.textSecondary,
        },
        cashAmountLabel: {
          ...fontSize.xs,
          fontWeight: "700",
          color: theme.textSecondary,
          textTransform: "uppercase",
          letterSpacing: 0.5,
        },
        cashAmountInput: {
          ...fontSize["2xl"],
          fontWeight: "700",
          color: theme.text,
          borderWidth: 1,
          borderColor: theme.inputBorder,
          backgroundColor: theme.inputBg,
          borderRadius: borderRadius.lg,
          paddingHorizontal: spacing[3],
          paddingVertical: spacing[2],
          fontVariant: ["tabular-nums"],
        },
        cashAmountHint: {
          ...fontSize.xs,
          color: theme.textMuted,
        },
        cashFullButton: {
          alignSelf: "flex-start",
          paddingVertical: spacing[1],
        },
        cashFullButtonText: {
          ...fontSize.sm,
          fontWeight: "600",
          color: colors.emerald[700],
        },
        cashModalActions: {
          flexDirection: "row",
          justifyContent: "flex-end",
          gap: spacing[2],
          marginTop: spacing[1],
        },
        lineBikePill: {
          borderRadius: 99,
          paddingHorizontal: spacing[2],
          paddingVertical: 2,
          flexShrink: 0,
        },
        lineBikePillService: {
          backgroundColor: colors.purple[100],
        },
        lineBikePillProduct: {
          backgroundColor: colors.blue[100],
        },
        lineBikePillText: {
          fontSize: 10,
          fontWeight: "500",
        },
        lineBikePillServiceText: {
          color: colors.purple[600],
        },
        lineBikePillProductText: {
          color: colors.blue[600],
        },
        bikeAssignSection: {
          borderTopWidth: 1,
          borderTopColor: theme.surfaceBorder,
          paddingTop: spacing[2],
          gap: spacing[1.5],
        },
        bikeAssignLabel: {
          ...fontSize.xs,
          color: theme.textSecondary,
          fontWeight: "500",
        },
        bikeAssignRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: spacing[1.5],
        },
        bikeAssignButton: {
          borderRadius: 99,
          paddingHorizontal: spacing[2.5],
          paddingVertical: spacing[1],
          borderWidth: 1,
          borderColor: theme.surfaceBorder,
          backgroundColor: theme.surface,
        },
        bikeAssignButtonNeutralSelected: {
          backgroundColor: colors.slate[700],
          borderColor: colors.slate[700],
        },
        bikeAssignButtonServiceSelected: {
          backgroundColor: colors.purple[600],
          borderColor: colors.purple[600],
        },
        bikeAssignButtonProductSelected: {
          backgroundColor: colors.blue[600],
          borderColor: colors.blue[600],
        },
        bikeAssignButtonText: {
          ...fontSize.xs,
          fontWeight: "500",
          color: theme.textSecondary,
        },
        bikeAssignButtonTextSelected: {
          color: colors.white,
        },
        bikeAccordionSection: {
          marginBottom: spacing[3],
          borderWidth: 1,
          borderColor: theme.surfaceBorder,
          borderRadius: borderRadius.xl,
          overflow: "hidden",
        },
        bikeAccordionHeader: {
          flexDirection: "row",
          alignItems: "center",
          gap: spacing[2.5],
          paddingHorizontal: spacing[3],
          paddingVertical: spacing[3],
          backgroundColor: theme.surface,
        },
        bikeAccordionImage: {
          width: 36,
          height: 36,
          borderRadius: borderRadius.md,
          backgroundColor: theme.placeholderBg,
        },
        bikeAccordionPlaceholder: {
          width: 36,
          height: 36,
          borderRadius: borderRadius.md,
          backgroundColor: theme.placeholderBg,
          justifyContent: "center",
          alignItems: "center",
        },
        bikeAccordionInfo: {
          flex: 1,
          gap: 1,
        },
        bikeAccordionName: {
          ...fontSize.sm,
          fontWeight: "600",
          color: theme.text,
        },
        bikeAccordionMeta: {
          ...fontSize.xs,
          color: theme.textSecondary,
        },
        bikeAccordionBadge: {
          minWidth: 20,
          height: 20,
          borderRadius: 10,
          backgroundColor: theme.subtleBg,
          borderWidth: 1,
          borderColor: theme.surfaceBorder,
          justifyContent: "center",
          alignItems: "center",
          paddingHorizontal: spacing[1.5],
        },
        bikeAccordionBadgeText: {
          fontSize: 11,
          fontWeight: "600",
          color: theme.textSecondary,
        },
        bikeAccordionBody: {
          borderTopWidth: 1,
          borderTopColor: theme.surfaceBorder,
          padding: spacing[3],
          gap: spacing[2],
          backgroundColor: theme.background,
        },
        bikeAccordionEmpty: {
          ...fontSize.xs,
          color: theme.textMuted,
          paddingVertical: spacing[2],
          textAlign: "center",
        },
      }),
    [theme]
  );

  return (
    <View>
      {/* Bike accordion sections */}
      {itemsByBike.length > 0 ? (
        <View style={{ marginBottom: spacing[1] }}>
          {itemsByBike.map((group) => {
            const isCollapsed = collapsedBikes.has(group.key);
            const itemCount = group.services.length + group.products.length;
            const isMultiBike = (job.jobBikes?.length ?? 0) > 1;
            const isAllBikes = group.key === "__all__";
            const bikeLabel = isAllBikes
              ? "All bikes"
              : group.bike
              ? group.bike.nickname?.trim()
                ? `${group.bike.nickname} (${group.bike.make} ${group.bike.model})`
                : `${group.bike.make} ${group.bike.model}`
              : "Unknown bike";
            const bikeMeta = isAllBikes
              ? "Items not assigned to a specific bike"
              : group.bike?.bikeType === "E_BIKE"
              ? "E-bike"
              : group.bike
              ? "Standard"
              : null;

            return (
              <View key={group.key} style={styles.bikeAccordionSection}>
                <TouchableOpacity
                  style={styles.bikeAccordionHeader}
                  onPress={() => toggleBikeSection(group.key)}
                  activeOpacity={0.7}
                >
                  {isAllBikes ? (
                    <View style={styles.bikeAccordionPlaceholder}>
                      <Ionicons name="layers-outline" size={18} color={theme.iconMuted} />
                    </View>
                  ) : group.bike?.imageUrl ? (
                    <Image source={{ uri: group.bike.imageUrl }} style={styles.bikeAccordionImage} />
                  ) : (
                    <View style={styles.bikeAccordionPlaceholder}>
                      <Ionicons name="bicycle" size={18} color={theme.iconMuted} />
                    </View>
                  )}
                  <View style={styles.bikeAccordionInfo}>
                    <Text style={styles.bikeAccordionName} numberOfLines={1}>
                      {bikeLabel}
                    </Text>
                    {bikeMeta ? (
                      <Text style={styles.bikeAccordionMeta}>{bikeMeta}</Text>
                    ) : null}
                  </View>
                  <View style={styles.bikeAccordionBadge}>
                    <Text style={styles.bikeAccordionBadgeText}>{itemCount}</Text>
                  </View>
                  <Ionicons
                    name={isCollapsed ? "chevron-forward" : "chevron-down"}
                    size={16}
                    color={theme.textMuted}
                  />
                </TouchableOpacity>

                {!isCollapsed && (
                  <View style={styles.bikeAccordionBody}>
                    {itemCount === 0 ? (
                      <Text style={styles.bikeAccordionEmpty}>No items assigned to this bike</Text>
                    ) : (
                      <>
                        {group.services.map((js) => {
                          const price =
                            typeof js.unitPrice === "string"
                              ? parseFloat(js.unitPrice)
                              : Number(js.unitPrice);
                          const qty = js.quantity || 1;
                          const lineTotal = price * qty;
                          const isSystem = Boolean(js.service?.isSystem);
                          const qtyBusy = updatingQty === js.id;
                          const isEditingPrice = editingPriceId === js.id;

                          return (
                            <View key={js.id} style={styles.lineItem}>
                              <View style={styles.lineItemTop}>
                                <View style={[styles.typeBadge, styles.typeBadgeService]}>
                                  <Text style={[styles.typeBadgeText, styles.typeBadgeServiceText]}>
                                    Service
                                  </Text>
                                </View>
                                <Text style={styles.lineItemName} numberOfLines={2}>
                                  {getJobServiceDisplayName(js, services)}
                                </Text>
                                <TouchableOpacity
                                  onPress={() =>
                                    Alert.alert(
                                      "Remove Service",
                                      `Remove "${getJobServiceDisplayName(js, services)}"?`,
                                      [
                                      { text: "Cancel", style: "cancel" },
                                      {
                                        text: "Remove",
                                        style: "destructive",
                                        onPress: () => handleRemoveService(js.id),
                                      },
                                    ])
                                  }
                                  disabled={removing === js.id}
                                  style={styles.removeButton}
                                >
                                  <Ionicons
                                    name="trash-outline"
                                    size={16}
                                    color={removing === js.id ? theme.textMuted : theme.textSecondary}
                                  />
                                </TouchableOpacity>
                              </View>

                              <View style={styles.lineItemBottom}>
                                <View style={styles.lineItemRow}>
                                  <Text style={styles.lineItemRowLabel}>Qty</Text>
                                  {!isSystem ? (
                                    <View
                                      style={styles.qtyControl}
                                      onStartShouldSetResponder={() => true}
                                    >
                                      <TouchableOpacity
                                        onPress={() => adjustServiceQuantity(js.id, qty - 1)}
                                        disabled={qty <= 1 || qtyBusy}
                                        style={[
                                          styles.qtyButton,
                                          (qty <= 1 || qtyBusy) && styles.qtyButtonDisabled,
                                        ]}
                                      >
                                        <Text style={styles.qtyButtonText}>−</Text>
                                      </TouchableOpacity>
                                      <Text style={styles.qtyValue}>{qtyBusy ? "…" : qty}</Text>
                                      <TouchableOpacity
                                        onPress={() => adjustServiceQuantity(js.id, qty + 1)}
                                        disabled={qtyBusy}
                                        style={[
                                          styles.qtyButton,
                                          qtyBusy && styles.qtyButtonDisabled,
                                        ]}
                                      >
                                        <Text style={styles.qtyButtonText}>+</Text>
                                      </TouchableOpacity>
                                    </View>
                                  ) : (
                                    <Text style={styles.lineItemRowValue}>{qty}</Text>
                                  )}
                                </View>

                                <View style={styles.lineItemRow}>
                                  <Text style={styles.lineItemRowLabel}>Unit price</Text>
                                  <View style={styles.priceRowRight}>
                                    {isSystem || updatingPrice === js.id ? (
                                      <Text style={styles.unitPriceText}>
                                        {updatingPrice === js.id ? "Saving…" : formatCurrency(price)}
                                      </Text>
                                    ) : isEditingPrice ? (
                                      <KeyboardDoneTextInput
                                        style={styles.priceInput}
                                        value={editingPriceValue}
                                        onChangeText={setEditingPriceValue}
                                        onBlur={() => handlePriceBlur(js.id, price)}
                                        keyboardType="decimal-pad"
                                        autoFocus
                                        selectTextOnFocus
                                      />
                                    ) : (
                                      <TouchableOpacity
                                        onPress={() => {
                                          setEditingPriceId(js.id);
                                          setEditingPriceValue(
                                            Number.isFinite(price) ? String(price) : "0"
                                          );
                                        }}
                                        style={styles.editablePriceTap}
                                      >
                                        <Text style={styles.unitPriceText}>{formatCurrency(price)}</Text>
                                        <Ionicons name="pencil" size={11} color={theme.textMuted} />
                                      </TouchableOpacity>
                                    )}
                                    <Text style={styles.lineTotalText}>{formatCurrency(lineTotal)}</Text>
                                  </View>
                                </View>

                                {js.notes ? (
                                  <View style={styles.notesRow}>
                                    <Ionicons name="document-text-outline" size={12} color={theme.textMuted} />
                                    <Text style={styles.notesText}>{js.notes}</Text>
                                  </View>
                                ) : null}

                                {isMultiBike ? (
                                  <View style={styles.bikeAssignSection}>
                                    <Text style={styles.bikeAssignLabel}>Bike</Text>
                                    <View style={styles.bikeAssignRow}>
                                      <TouchableOpacity
                                        onPress={() => assignServiceBike(js.id, null)}
                                        disabled={updatingServiceBike === js.id}
                                        style={[
                                          styles.bikeAssignButton,
                                          !js.jobBikeId && styles.bikeAssignButtonNeutralSelected,
                                        ]}
                                      >
                                        <Text style={[
                                          styles.bikeAssignButtonText,
                                          !js.jobBikeId && styles.bikeAssignButtonTextSelected,
                                        ]}>All bikes</Text>
                                      </TouchableOpacity>
                                      {(job.jobBikes ?? []).map((b) => {
                                        const label = b.nickname?.trim() || `${b.make} ${b.model}`;
                                        const isSelected = js.jobBikeId === b.id;
                                        return (
                                          <TouchableOpacity
                                            key={b.id}
                                            onPress={() => assignServiceBike(js.id, isSelected ? null : b.id)}
                                            disabled={updatingServiceBike === js.id}
                                            style={[
                                              styles.bikeAssignButton,
                                              isSelected && styles.bikeAssignButtonServiceSelected,
                                            ]}
                                          >
                                            <Text style={[
                                              styles.bikeAssignButtonText,
                                              isSelected && styles.bikeAssignButtonTextSelected,
                                            ]}>{label}</Text>
                                          </TouchableOpacity>
                                        );
                                      })}
                                    </View>
                                  </View>
                                ) : null}
                              </View>
                            </View>
                          );
                        })}

                        {group.products.map((jp) => {
                          const price =
                            typeof jp.unitPrice === "string"
                              ? parseFloat(jp.unitPrice)
                              : Number(jp.unitPrice);
                          const qty = jp.quantity || 1;
                          const lineTotal = price * qty;
                          const qtyBusy = updatingQty === jp.id;

                          return (
                            <View key={jp.id} style={styles.lineItem}>
                              <View style={styles.lineItemTop}>
                                <View style={[styles.typeBadge, styles.typeBadgeProduct]}>
                                  <Text style={[styles.typeBadgeText, styles.typeBadgeProductText]}>
                                    Part
                                  </Text>
                                </View>
                                <Text style={styles.lineItemName} numberOfLines={2}>
                                  {getJobProductDisplayName(jp, products)}
                                </Text>
                                <TouchableOpacity
                                  onPress={() =>
                                    Alert.alert(
                                      "Remove Part",
                                      `Remove "${getJobProductDisplayName(jp, products)}"?`,
                                      [
                                        { text: "Cancel", style: "cancel" },
                                        {
                                          text: "Remove",
                                          style: "destructive",
                                          onPress: () => handleRemoveProduct(jp.id),
                                        },
                                      ]
                                    )
                                  }
                                  disabled={removingProduct === jp.id}
                                  style={styles.removeButton}
                                >
                                  <Ionicons
                                    name="trash-outline"
                                    size={16}
                                    color={removingProduct === jp.id ? theme.textMuted : theme.textSecondary}
                                  />
                                </TouchableOpacity>
                              </View>

                              <View style={styles.lineItemBottom}>
                                <View style={styles.lineItemRow}>
                                  <Text style={styles.lineItemRowLabel}>Qty</Text>
                                  <View
                                    style={styles.qtyControl}
                                    onStartShouldSetResponder={() => true}
                                  >
                                    <TouchableOpacity
                                      onPress={() => adjustProductQuantity(jp.id, qty - 1)}
                                      disabled={qty <= 1 || qtyBusy}
                                      style={[
                                        styles.qtyButton,
                                        (qty <= 1 || qtyBusy) && styles.qtyButtonDisabled,
                                      ]}
                                    >
                                      <Text style={styles.qtyButtonText}>−</Text>
                                    </TouchableOpacity>
                                    <Text style={styles.qtyValue}>{qtyBusy ? "…" : qty}</Text>
                                    <TouchableOpacity
                                      onPress={() => adjustProductQuantity(jp.id, qty + 1)}
                                      disabled={qtyBusy}
                                      style={[
                                        styles.qtyButton,
                                        qtyBusy && styles.qtyButtonDisabled,
                                      ]}
                                    >
                                      <Text style={styles.qtyButtonText}>+</Text>
                                    </TouchableOpacity>
                                  </View>
                                </View>

                                <View style={styles.lineItemRow}>
                                  <Text style={styles.lineItemRowLabel}>Unit price</Text>
                                  <View style={styles.priceRowRight}>
                                    {updatingProductPrice === jp.id ? (
                                      <Text style={styles.unitPriceText}>Saving…</Text>
                                    ) : editingProductPriceId === jp.id ? (
                                      <KeyboardDoneTextInput
                                        style={styles.priceInput}
                                        value={editingProductPriceValue}
                                        onChangeText={setEditingProductPriceValue}
                                        onBlur={() => handleProductPriceBlur(jp.id, price)}
                                        keyboardType="decimal-pad"
                                        autoFocus
                                        selectTextOnFocus
                                      />
                                    ) : (
                                      <TouchableOpacity
                                        onPress={() => {
                                          setEditingProductPriceId(jp.id);
                                          setEditingProductPriceValue(
                                            Number.isFinite(price) ? String(price) : "0"
                                          );
                                        }}
                                        style={styles.editablePriceTap}
                                      >
                                        <Text style={styles.unitPriceText}>{formatCurrency(price)}</Text>
                                        <Ionicons name="pencil" size={11} color={theme.textMuted} />
                                      </TouchableOpacity>
                                    )}
                                    <Text style={styles.lineTotalText}>{formatCurrency(lineTotal)}</Text>
                                  </View>
                                </View>

                                {jp.notes ? (
                                  <View style={styles.notesRow}>
                                    <Ionicons name="document-text-outline" size={12} color={theme.textMuted} />
                                    <Text style={styles.notesText}>{jp.notes}</Text>
                                  </View>
                                ) : null}

                                {isMultiBike ? (
                                  <View style={styles.bikeAssignSection}>
                                    <Text style={styles.bikeAssignLabel}>Bike</Text>
                                    <View style={styles.bikeAssignRow}>
                                      <TouchableOpacity
                                        onPress={() => assignProductBike(jp.id, null)}
                                        disabled={updatingProductBike === jp.id}
                                        style={[
                                          styles.bikeAssignButton,
                                          !jp.jobBikeId && styles.bikeAssignButtonNeutralSelected,
                                        ]}
                                      >
                                        <Text style={[
                                          styles.bikeAssignButtonText,
                                          !jp.jobBikeId && styles.bikeAssignButtonTextSelected,
                                        ]}>All bikes</Text>
                                      </TouchableOpacity>
                                      {(job.jobBikes ?? []).map((b) => {
                                        const label = b.nickname?.trim() || `${b.make} ${b.model}`;
                                        const isSelected = jp.jobBikeId === b.id;
                                        return (
                                          <TouchableOpacity
                                            key={b.id}
                                            onPress={() => assignProductBike(jp.id, isSelected ? null : b.id)}
                                            disabled={updatingProductBike === jp.id}
                                            style={[
                                              styles.bikeAssignButton,
                                              isSelected && styles.bikeAssignButtonProductSelected,
                                            ]}
                                          >
                                            <Text style={[
                                              styles.bikeAssignButtonText,
                                              isSelected && styles.bikeAssignButtonTextSelected,
                                            ]}>{label}</Text>
                                          </TouchableOpacity>
                                        );
                                      })}
                                    </View>
                                  </View>
                                ) : null}
                              </View>
                            </View>
                          );
                        })}
                      </>
                    )}
                  </View>
                )}
              </View>
            );
          })}
        </View>
      ) : (
        /* No bikes on job — flat fallback */
        <View>
          <Text style={styles.sectionTitle}>Line items</Text>
          {jobServices.length === 0 && jobProductsList.length === 0 ? (
            <Text style={styles.emptyText}>
              No services or products on this job yet. Add line items below.
            </Text>
          ) : null}
        </View>
      )}

      {/* Add buttons */}
      <View style={styles.addButtons}>
        <TouchableOpacity
          style={styles.addButton}
          onPress={() => {
            Keyboard.dismiss();
            setServiceSearch("");
            setShowServicePicker(true);
          }}
          disabled={adding}
        >
          <Ionicons name="add" size={16} color={theme.text} />
          <Text style={styles.addButtonText}>
            {adding ? "Adding…" : "Add service"}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.addButton}
          onPress={() => {
            Keyboard.dismiss();
            setProductSearch("");
            void refetchProducts();
            setShowProductPicker(true);
          }}
          disabled={addingProduct}
        >
          <Ionicons name="add" size={16} color={theme.text} />
          <Text style={styles.addButtonText}>
            {addingProduct ? "Adding…" : "Add product"}
          </Text>
        </TouchableOpacity>
      </View>

      {/* Total */}
      <TotalsBreakdown totals={totals} discountReason={job.discountReason} />
      <View style={styles.totalRow}>
        <Text style={styles.totalLabel}>Total</Text>
        <Text style={styles.totalAmount}>{formatCurrency(total)}</Text>
      </View>

      <View style={styles.paymentSummary}>
        <View style={styles.paymentSummaryRow}>
          <Text style={styles.paymentSummaryLabel}>Paid</Text>
          <Text style={styles.paymentSummaryValue}>{formatCurrency(paidTowardTotal)}</Text>
        </View>
        <View style={styles.remainingRow}>
          <Text style={styles.remainingLabel}>Remaining</Text>
          <Text
            style={[
              styles.remainingValue,
              remaining > 0 && styles.remainingValueDue,
            ]}
          >
            {formatCurrency(remaining)}
          </Text>
        </View>
      </View>

      {/* Payment area */}
      {paymentSummary.isPaidInFull ? (
        <View>
          <View style={styles.paidBlock}>
            <Ionicons
              name="checkmark-circle"
              size={20}
              color={colors.emerald[600]}
            />
            <Text style={styles.paidText}>Paid</Text>
          </View>
          {job.customer?.email?.trim() ? (
            <View style={styles.resendRow}>
              <TouchableOpacity
                onPress={handleResendReceipt}
                disabled={resending}
              >
                <Text style={styles.resendText}>
                  {resending ? "Sending…" : "Resend receipt"}
                </Text>
              </TouchableOpacity>
              <Text style={styles.resendHint}>
                to {job.customer.email}
              </Text>
            </View>
          ) : (
            <Text style={styles.noEmailHint}>
              No customer email on this job. Add a customer with an email to send
              the receipt.
            </Text>
          )}
        </View>
      ) : (
        <View style={styles.paymentActions}>
          {/* Tap to Pay is hidden until the Apple entitlement is approved.
          <TouchableOpacity
            style={styles.tapToPayButton}
            onPress={() => setShowTapToPay(true)}
            activeOpacity={0.7}
          >
            <Ionicons name="phone-portrait" size={16} color={colors.white} />
            <Text style={styles.tapToPayText}>Tap to Pay</Text>
          </TouchableOpacity>
          */}
          <View style={styles.paymentRow}>
            <TouchableOpacity
              style={styles.payOnlineButton}
              onPress={handlePayOnline}
              activeOpacity={0.7}
            >
              <Ionicons name="card" size={16} color={colors.white} />
              <Text style={styles.payOnlineText}>
                {paymentSummary.totalPaid > 0 ? "Pay balance" : "Pay online"}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.cashButton}
              onPress={openCashModal}
              activeOpacity={0.7}
            >
              <Ionicons name="cash" size={16} color={colors.emerald[700]} />
              <Text style={styles.cashButtonText}>Record cash</Text>
            </TouchableOpacity>
          </View>
          <TouchableOpacity
            style={styles.copyLinkButton}
            onPress={handleCopyPaymentLink}
          >
            <Ionicons
              name={copiedLink ? "checkmark" : "copy-outline"}
              size={16}
              color={
                copiedLink ? colors.emerald[600] : theme.textSecondary
              }
            />
            <Text
              style={[
                styles.copyLinkText,
                copiedLink && { color: colors.emerald[600] },
              ]}
            >
              {copiedLink ? "Copied!" : "Copy payment link"}
            </Text>
          </TouchableOpacity>
        </View>
      )}

      {/* Service picker modal */}
      <Modal
        visible={showServicePicker}
        transparent
        animationType="slide"
        statusBarTranslucent
        onRequestClose={closeServicePicker}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : "height"}
          style={{ flex: 1 }}
        >
          <View style={styles.pickerBackdrop}>
            <Pressable
              style={StyleSheet.absoluteFillObject}
              onPress={closeServicePicker}
            />
            <View style={styles.pickerSheet}>
              <View style={styles.pickerHandle} />
              <Text style={styles.pickerTitle}>Add Service</Text>
              <TextInput
                style={styles.pickerSearch}
                placeholder="Search or type a custom service…"
                placeholderTextColor={theme.textMuted}
                value={serviceSearch}
                onChangeText={setServiceSearch}
                autoFocus
              />
              <FlatList
                data={filteredServices}
                keyExtractor={(item) => item.id}
                renderItem={({ item }) => {
                  const canAdd = canAddCatalogService(item.id);
                  const isAttached = attachedServiceIds.has(item.id);
                  return (
                    <TouchableOpacity
                      style={[styles.pickerItem, !canAdd && styles.pickerItemDisabled]}
                      onPress={() => {
                        if (canAdd && !adding) handleAddService(item.id);
                      }}
                      disabled={!canAdd || adding}
                    >
                      <View style={styles.pickerItemInfo}>
                        <Text
                          style={[
                            styles.pickerItemName,
                            !canAdd && styles.pickerItemNameDisabled,
                          ]}
                        >
                          {item.name}
                        </Text>
                        {isAttached && isMultiBike && canAdd ? (
                          <Text style={styles.pickerItemHint}>Add to another bike</Text>
                        ) : !canAdd ? (
                          <Text style={styles.pickerItemHint}>Already added</Text>
                        ) : null}
                      </View>
                      <Text style={styles.pickerItemPrice}>
                        {formatCurrency(item.price)}
                      </Text>
                    </TouchableOpacity>
                  );
                }}
                ListEmptyComponent={
                  serviceSearch.trim() ? (
                    <TouchableOpacity
                      style={styles.customServiceOption}
                      onPress={() => handleAddCustomService(serviceSearch)}
                    >
                      <Ionicons
                        name="add-circle"
                        size={18}
                        color={colors.purple[600]}
                      />
                      <Text style={styles.customServiceText}>
                        Add "{serviceSearch.trim()}" as custom service
                      </Text>
                    </TouchableOpacity>
                  ) : (
                    <Text style={styles.pickerEmpty}>
                      No services found. Type a name to add a custom one.
                    </Text>
                  )
                }
                keyboardShouldPersistTaps="always"
              />
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* Product picker modal */}
      <Modal
        visible={showProductPicker}
        transparent
        animationType="slide"
        statusBarTranslucent
        onRequestClose={closeProductPicker}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : "height"}
          style={{ flex: 1 }}
        >
          <View style={styles.pickerBackdrop}>
            <Pressable
              style={StyleSheet.absoluteFillObject}
              onPress={closeProductPicker}
            />
            <View style={styles.pickerSheet}>
              <View style={styles.pickerHandle} />
              <Text style={styles.pickerTitle}>Add Product</Text>
              <TextInput
                style={styles.pickerSearch}
                placeholder="Search products…"
                placeholderTextColor={theme.textMuted}
                value={productSearch}
                onChangeText={setProductSearch}
                autoFocus
              />
              <FlatList
                data={filteredProducts}
                keyExtractor={(item) => item.id}
                renderItem={({ item }) => {
                  const isAttached = attachedProductIds.has(item.id);
                  const canAddProduct = isMultiBike || !isAttached;
                  return (
                    <TouchableOpacity
                      style={[
                        styles.pickerItem,
                        !canAddProduct && styles.pickerItemDisabled,
                      ]}
                      onPress={() => {
                        if (canAddProduct && !addingProduct) handleAddProduct(item.id);
                      }}
                      disabled={!canAddProduct || addingProduct}
                    >
                      <View style={styles.pickerItemInfo}>
                        <Text
                          style={[
                            styles.pickerItemName,
                            !canAddProduct && styles.pickerItemNameDisabled,
                          ]}
                        >
                          {item.name}
                        </Text>
                        <Text style={styles.pickerItemMeta}>
                          Stock: {item.stockQuantity}
                          {!canAddProduct
                            ? " · Already added"
                            : isAttached
                              ? " · Add another"
                              : ""}
                        </Text>
                      </View>
                      <Text style={styles.pickerItemPrice}>
                        {formatCurrency(item.price)}
                      </Text>
                    </TouchableOpacity>
                  );
                }}
                ListEmptyComponent={
                  <Text style={styles.pickerEmpty}>No matching products</Text>
                }
                keyboardShouldPersistTaps="always"
              />
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* Tap to Pay sheet is hidden until the Apple entitlement is approved.
      <TapToPaySheet
        visible={showTapToPay}
        jobId={job.id}
        total={remaining}
        onClose={() => setShowTapToPay(false)}
        onJobPaid={async () => {
          setShowTapToPay(false);
          await refetchJob();
        }}
      />
      */}

      {/* Record cash confirmation modal */}
      <Modal
        visible={showCashConfirm}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={closeCashModal}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : "height"}
          style={{ flex: 1 }}
        >
          <Pressable
            style={styles.cashModalBackdrop}
            onPress={closeCashModal}
          >
            <Pressable
              style={styles.cashModalSheet}
              onPress={(e) => e.stopPropagation()}
            >
              <View style={styles.cashModalHeader}>
                <View style={styles.cashModalIcon}>
                  <Ionicons name="cash" size={20} color={colors.emerald[600]} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.cashModalTitle}>Record cash payment</Text>
                  <Text style={styles.cashModalDesc}>
                    Enter the cash received. The remaining balance is{" "}
                    {formatCurrency(remaining)}
                    {totals.tax > 0
                      ? `, including ${formatCurrency(totals.tax)} sales tax (${Number(totals.taxRatePercent.toFixed(3))}%)`
                      : ""}
                    .
                  </Text>
                </View>
              </View>
              <View>
                <Text style={styles.cashAmountLabel}>Cash received</Text>
                <KeyboardDoneTextInput
                  style={styles.cashAmountInput}
                  value={cashAmountInput}
                  onChangeText={setCashAmountInput}
                  keyboardType="decimal-pad"
                  placeholder="0.00"
                  placeholderTextColor={theme.textMuted}
                  selectTextOnFocus
                  autoFocus
                />
                <Text style={styles.cashAmountHint}>
                  Record a partial payment or the full remaining balance.
                </Text>
              </View>
              <TouchableOpacity
                style={styles.cashFullButton}
                onPress={() => setCashAmountInput(currencyInputValue(remaining))}
                disabled={recordingCash}
              >
                <Text style={styles.cashFullButtonText}>
                  Use full balance ({formatCurrency(remaining)})
                </Text>
              </TouchableOpacity>
              <View style={styles.cashModalActions}>
                <Button
                  title="Cancel"
                  onPress={closeCashModal}
                  variant="ghost"
                  size="md"
                  disabled={recordingCash}
                />
                <Button
                  title={
                    recordingCash
                      ? "Recording…"
                      : canRecordCash
                      ? `Record ${formatCurrency(cashAmount)}`
                      : "Record cash"
                  }
                  onPress={handleRecordCash}
                  variant="primary"
                  size="md"
                  loading={recordingCash}
                  disabled={!canRecordCash}
                  style={{ backgroundColor: colors.emerald[600] }}
                />
              </View>
            </Pressable>
          </Pressable>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}
