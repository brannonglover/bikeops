import { useMemo } from "react";
import { StyleSheet, Text, View } from "react-native";
import { spacing, fontSize } from "@/lib/theme";
import { useTheme } from "@/lib/ThemeContext";
import { formatCurrency } from "@/lib/format";
import type { JobTotals } from "@/lib/job-payments";

function formatRate(rate: number): string {
  return `${Number(rate.toFixed(3))}%`;
}

/**
 * Subtotal, discount and tax rows shown above a job's Total. Renders nothing
 * when the job has neither a discount nor tax, so untaxed bills look as before.
 */
export function TotalsBreakdown({
  totals,
  discountReason,
}: {
  totals: JobTotals;
  discountReason?: string | null;
}) {
  const { theme } = useTheme();
  const styles = useMemo(
    () =>
      StyleSheet.create({
        wrap: {
          marginTop: spacing[4],
          gap: spacing[1.5],
        },
        row: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: spacing[3],
        },
        label: {
          ...fontSize.sm,
          color: theme.textSecondary,
          flexShrink: 1,
        },
        value: {
          ...fontSize.sm,
          color: theme.text,
          fontVariant: ["tabular-nums"],
        },
      }),
    [theme]
  );

  if (totals.discount <= 0 && totals.tax <= 0) return null;

  return (
    <View style={styles.wrap}>
      <View style={styles.row}>
        <Text style={styles.label}>Subtotal</Text>
        <Text style={styles.value}>{formatCurrency(totals.itemsTotal)}</Text>
      </View>
      {totals.discount > 0 ? (
        <View style={styles.row}>
          <Text style={styles.label} numberOfLines={1}>
            Discount{discountReason?.trim() ? ` (${discountReason.trim()})` : ""}
          </Text>
          <Text style={styles.value}>−{formatCurrency(totals.discount)}</Text>
        </View>
      ) : null}
      {totals.tax > 0 ? (
        <View style={styles.row}>
          <Text style={styles.label}>Sales tax ({formatRate(totals.taxRatePercent)})</Text>
          <Text style={styles.value}>{formatCurrency(totals.tax)}</Text>
        </View>
      ) : null}
    </View>
  );
}
