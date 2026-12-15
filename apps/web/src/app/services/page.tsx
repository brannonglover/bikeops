"use client";

import { useState, useEffect, useRef, useMemo } from "react";
import { Price } from "@/components/ui/Price";
import { RowActionButton } from "@/components/ui/RowActionButton";
import { ServiceName } from "@/components/ui/ServiceName";
import { CatalogPageSkeleton } from "@/components/ui/Skeleton";
import { CatalogChips } from "@/components/ui/CatalogChips";
import { matchesCatalogChip } from "@/lib/catalog-chips";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useIsMobileBoard } from "@/hooks/useIsMobileBoard";

interface Service {
  id: string;
  name: string;
  description: string | null;
  price: number;
  isSystem?: boolean;
  isHidden?: boolean;
}

export default function ServicesPage() {
  const { confirm, confirmDialog } = useConfirm();
  const [services, setServices] = useState<Service[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editPrice, setEditPrice] = useState("");
  const [showAddForm, setShowAddForm] = useState(false);
  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [newPrice, setNewPrice] = useState("");
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<{
    created: number;
    errors?: { row: number; message: string }[];
  } | null>(null);
  const [importPreview, setImportPreview] = useState<{
    file: File;
    headers: string[];
    sampleRows: string[][];
    rowCount: number;
  } | null>(null);
  const [importMapping, setImportMapping] = useState({
    nameColumn: 0,
    descriptionColumn: 1 as number | null,
    priceColumn: 2,
  });
  const [firstRowIsHeader, setFirstRowIsHeader] = useState(true);
  const [expandedServiceIds, setExpandedServiceIds] = useState<Set<string>>(new Set());
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedChip, setSelectedChip] = useState<string | null>(null);
  const [actionsOpen, setActionsOpen] = useState(false);
  /** Phones: services open in a bottom sheet, like the native app. */
  const [sheet, setSheet] = useState<"new" | "edit" | null>(null);
  const isMobile = useIsMobileBoard();
  const actionsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (actionsRef.current && !actionsRef.current.contains(e.target as Node)) {
        setActionsOpen(false);
      }
    };
    document.addEventListener("click", handleClickOutside);
    return () => document.removeEventListener("click", handleClickOutside);
  }, []);

  const toggleExpanded = (id: string) => {
    setExpandedServiceIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  useEffect(() => {
    const url = searchQuery
      ? `/api/services?q=${encodeURIComponent(searchQuery)}`
      : "/api/services";
    fetch(url)
      .then((res) => res.json())
      .then((data) => {
        const normalized = (Array.isArray(data) ? data : []).map((s: Service & { price?: unknown }) => ({
          ...s,
          price: typeof s.price === "string" ? parseFloat(s.price) : Number(s.price ?? 0),
        }));
        setServices(normalized);
      })
      .finally(() => setLoading(false));
  }, [searchQuery]);

  // Name only: service descriptions are checklists ("adjust brakes, true
  // wheels…") that would file a tune-up under every chip.
  const chipTexts = useMemo(() => services.map((s) => s.name), [services]);
  const visibleServices = useMemo(
    () =>
      selectedChip
        ? services.filter((_, i) => matchesCatalogChip(selectedChip, chipTexts[i]))
        : services,
    [services, chipTexts, selectedChip]
  );

  const startEdit = (s: Service) => {
    setEditing(s.id);
    setEditName(s.name);
    setEditDescription(s.description ?? "");
    setEditPrice(String(s.price));
  };

  const cancelEdit = () => {
    setEditing(null);
  };

  const saveEdit = async () => {
    if (!editing) return;
    const editingId = editing;
    const snapshot = services;
    const updatedPrice = parseFloat(editPrice) || 0;

    setServices((prev) =>
      prev.map((s) =>
        s.id === editingId
          ? { ...s, name: editName, description: editDescription || null, price: updatedPrice }
          : s
      )
    );
    setEditing(null);

    fetch(`/api/services/${editingId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: editName,
        description: editDescription || null,
        price: updatedPrice,
      }),
    })
      .then(async (res) => {
        if (res.ok) {
          const updated = await res.json();
          setServices((prev) =>
            prev.map((s) =>
              s.id === updated.id
                ? { ...updated, price: typeof updated.price === "string" ? parseFloat(updated.price) : Number(updated.price) }
                : s
            )
          );
        } else {
          setServices(snapshot);
          const err = await res.json();
          alert(err.error || "Failed to save");
        }
      })
      .catch(() => {
        setServices(snapshot);
        alert("Failed to save service");
      });
  };

  const handleAdd = async () => {
    if (!newName.trim()) return;
    const tempId = `temp-${Date.now()}`;
    const optimistic: Service = {
      id: tempId,
      name: newName.trim(),
      description: newDescription.trim() || null,
      price: parseFloat(newPrice) || 0,
    };

    setServices((prev) => [...prev, optimistic]);
    setShowAddForm(false);
    setNewName("");
    setNewDescription("");
    setNewPrice("");

    fetch("/api/services", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: optimistic.name,
        description: optimistic.description,
        price: optimistic.price,
      }),
    })
      .then(async (res) => {
        if (res.ok) {
          const created = await res.json();
          setServices((prev) =>
            prev.map((s) =>
              s.id === tempId
                ? { ...created, price: typeof created.price === "string" ? parseFloat(created.price) : Number(created.price) }
                : s
            )
          );
        } else {
          setServices((prev) => prev.filter((s) => s.id !== tempId));
          const err = await res.json();
          alert(err.error || "Failed to create");
        }
      })
      .catch(() => {
        setServices((prev) => prev.filter((s) => s.id !== tempId));
        alert("Failed to create service");
      });
  };

  const handleExport = () => {
    const headers = ["name", "description", "price"];
    const rows = services.map((s) =>
      [s.name, s.description ?? "", String(s.price)]
        .map((v) =>
          v.includes(",") || v.includes('"') || v.includes("\n")
            ? `"${v.replace(/"/g, '""')}"`
            : v
        )
        .join(",")
    );
    const csv = [headers.join(","), ...rows].join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `services-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    setActionsOpen(false);
  };

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImporting(true);
    setImportResult(null);
    setImportPreview(null);
    try {
      const formData = new FormData();
      formData.append("file", file);
      formData.append("firstRowIsHeader", "true");
      const res = await fetch("/api/services/import/preview", {
        method: "POST",
        body: formData,
      });
      const data = await res.json();
      if (res.ok) {
        const colCount = data.headers?.length ?? 0;
        setImportPreview({
          file,
          headers: data.headers ?? [],
          sampleRows: data.sampleRows ?? [],
          rowCount: data.rowCount ?? 0,
        });
        setFirstRowIsHeader(true);
        setImportMapping({
          nameColumn: 0,
          descriptionColumn: colCount >= 3 ? 1 : null,
          priceColumn: colCount >= 3 ? 2 : Math.min(1, Math.max(0, colCount - 1)),
        });
      } else {
        alert(data.detail ? `${data.error}\n\n${data.detail}` : data.error || "Preview failed");
      }
    } catch {
      alert("Preview failed");
    } finally {
      setImporting(false);
      e.target.value = "";
    }
  };

  const handleConfirmImport = async () => {
    if (!importPreview) return;
    setImporting(true);
    setImportResult(null);
    try {
      const formData = new FormData();
      formData.append("file", importPreview.file);
      formData.append("mapping", JSON.stringify(importMapping));
      formData.append("firstRowIsHeader", String(firstRowIsHeader));
      const res = await fetch("/api/services/import", { method: "POST", body: formData });
      const data = await res.json();
      if (res.ok) {
        setImportResult({ created: data.created, errors: data.errors });
        setImportPreview(null);
        fetch("/api/services")
          .then((r) => r.json())
          .then((d) => {
            const normalized = (Array.isArray(d) ? d : []).map((s: Service & { price?: unknown }) => ({
              ...s,
              price: typeof s.price === "string" ? parseFloat(s.price) : Number(s.price ?? 0),
            }));
            setServices(normalized);
          });
      } else {
        alert(data.detail ? `${data.error}\n\n${data.detail}` : data.error || "Import failed");
      }
    } catch {
      alert("Import failed");
    } finally {
      setImporting(false);
    }
  };

  const handleToggleHidden = (id: string, currentlyHidden: boolean) => {
    const snapshot = services;
    setServices((prev) =>
      prev.map((s) => (s.id === id ? { ...s, isHidden: !currentlyHidden } : s))
    );

    fetch(`/api/services/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isHidden: !currentlyHidden }),
    })
      .then(async (res) => {
        if (!res.ok) {
          setServices(snapshot);
          const err = await res.json();
          alert(err.error || "Failed to update visibility");
        }
      })
      .catch(() => {
        setServices(snapshot);
        alert("Failed to update visibility");
      });
  };

  const handleDelete = async (id: string, name: string) => {
    if (
      !(await confirm({
        title: "Delete service?",
        message: `Delete "${name}"? This removes it from your catalog.`,
        confirmLabel: "Delete service",
      }))
    )
      return;
    const snapshot = services;
    setServices((prev) => prev.filter((s) => s.id !== id));

    fetch(`/api/services/${id}`, { method: "DELETE" })
      .then(async (res) => {
        if (!res.ok) {
          setServices(snapshot);
          const err = await res.json();
          alert(err.error || "Failed to delete");
        }
      })
      .catch(() => {
        setServices(snapshot);
        alert("Failed to delete service");
      });
  };

  if (loading) {
    return <CatalogPageSkeleton titleWidth="w-32" variant="list" label="Loading services" />;
  }

  return (
    <div className="w-full min-w-0">
      {confirmDialog}
      <h1 className="hidden md:block text-2xl font-bold text-blue-900 mb-2">Services</h1>
      <p className="hidden md:block text-slate-600 mb-6">
        Add and manage services you offer. These can be attached to jobs when creating or editing them.{" "}
        <span className="text-slate-500">
          Import from CSV or Excel. Map your spreadsheet columns to name, description (optional), and price.
        </span>
      </p>

      <div className="flex flex-wrap gap-3 mb-4 md:mb-6 items-center">
        {!showAddForm ? (
          <>
            <button
              onClick={() => (isMobile ? setSheet("new") : setShowAddForm(true))}
              className="w-full md:w-auto px-4 py-2.5 md:py-2 bg-amber-500 hover:bg-amber-600 md:bg-emerald-600 md:hover:bg-emerald-700 text-white rounded-lg transition-colors font-semibold md:font-medium touch-manipulation"
            >
              + Add Service
            </button>
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search by name or description..."
              className="w-full md:w-56 px-3 py-2.5 md:py-2 border border-slate-300 rounded-lg focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 outline-none"
            />
            {/* Import / export are desk tasks; the native app has no equivalent. */}
            <div className="hidden md:block ml-auto relative" ref={actionsRef}>
              <button
                type="button"
                onClick={() => setActionsOpen((o) => !o)}
                className="px-4 py-2 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 font-medium text-slate-700"
              >
                Actions ▾
              </button>
              {actionsOpen && (
                <div className="absolute right-0 mt-1 py-1 w-48 bg-white border border-slate-200 rounded-lg shadow-lg z-10">
                  <button
                    type="button"
                    onClick={handleExport}
                    className="w-full text-left px-4 py-2 text-sm text-slate-700 hover:bg-slate-50"
                  >
                    Export
                  </button>
                  <label className="block px-4 py-2 text-sm text-slate-700 hover:bg-slate-50 cursor-pointer">
                    <input
                      type="file"
                      accept=".csv,.xlsx,.xls"
                      onChange={(e) => {
                        handleFileSelect(e);
                        setActionsOpen(false);
                      }}
                      disabled={importing}
                      className="sr-only"
                    />
                    {importing ? "Loading..." : "Import"}
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      const csv =
                        "name,description,price\nFull Service,Complete bike tune-up,125.00\nBrake Pad Replacement,Front and rear pads,45.00";
                      const blob = new Blob([csv], { type: "text/csv" });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement("a");
                      a.href = url;
                      a.download = "services-template.csv";
                      a.click();
                      URL.revokeObjectURL(url);
                      setActionsOpen(false);
                    }}
                    className="w-full text-left px-4 py-2 text-sm text-slate-700 hover:bg-slate-50"
                  >
                    Download sample CSV
                  </button>
                </div>
              )}
            </div>
          </>
        ) : (
          <div className="p-4 border border-slate-200 rounded-lg bg-white shadow-sm space-y-3 w-full">
          <h3 className="font-semibold text-slate-900">New Service</h3>
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">Name</label>
            <input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              className="w-full px-4 py-2 border border-slate-300 rounded-lg"
              placeholder="e.g. Full Service, Brake Pad Replacement"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">Description</label>
            <textarea
              value={newDescription}
              onChange={(e) => setNewDescription(e.target.value)}
              rows={2}
              className="w-full px-4 py-2 border border-slate-300 rounded-lg"
              placeholder="Brief description of the service"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">Price ($)</label>
            <input
              type="number"
              step="0.01"
              min="0"
              value={newPrice}
              onChange={(e) => setNewPrice(e.target.value)}
              className="w-full px-4 py-2 border border-slate-300 rounded-lg"
              placeholder="0.00"
            />
          </div>
          <div className="flex gap-2">
            <button
              onClick={handleAdd}
              disabled={!newName.trim()}
              className="px-4 py-2 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 disabled:opacity-50"
            >
              Add
            </button>
            <button
              onClick={() => {
                setShowAddForm(false);
                setNewName("");
                setNewDescription("");
                setNewPrice("");
              }}
              className="px-4 py-2 text-slate-600 hover:text-slate-800"
            >
              Cancel
            </button>
          </div>
        </div>
        )}
      </div>

      {importPreview && (
        <div className="mb-6 p-4 border border-slate-200 rounded-lg bg-white shadow-sm space-y-4">
          <div className="flex justify-between items-center">
            <h3 className="font-semibold text-slate-900">
              Map columns · {importPreview.rowCount} row{importPreview.rowCount !== 1 ? "s" : ""} to import
            </h3>
            <button
              type="button"
              onClick={() => setImportPreview(null)}
              className="text-slate-500 hover:text-slate-700"
              aria-label="Cancel import"
            >
              × Cancel
            </button>
          </div>

          <label className="flex items-center gap-2 text-sm text-slate-700">
            <input
              type="checkbox"
              checked={firstRowIsHeader}
              onChange={async (e) => {
                const checked = e.target.checked;
                setFirstRowIsHeader(checked);
                if (importPreview) {
                  setImporting(true);
                  try {
                    const formData = new FormData();
                    formData.append("file", importPreview.file);
                    formData.append("firstRowIsHeader", String(checked));
                    const res = await fetch("/api/services/import/preview", {
                      method: "POST",
                      body: formData,
                    });
                    const data = await res.json();
                    if (res.ok) {
                      const colCount = data.headers?.length ?? 0;
                      setImportPreview((p) =>
                        p
                          ? {
                              ...p,
                              headers: data.headers ?? [],
                              sampleRows: data.sampleRows ?? [],
                              rowCount: data.rowCount ?? 0,
                            }
                          : null
                      );
                      setImportMapping((m) => ({
                        ...m,
                        descriptionColumn: colCount >= 3 ? 1 : null,
                        priceColumn: colCount >= 3 ? 2 : Math.min(1, Math.max(0, colCount - 1)),
                      }));
                    }
                  } finally {
                    setImporting(false);
                  }
                }
              }}
            />
            First row contains column headers
          </label>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Service name</label>
              <select
                value={importMapping.nameColumn}
                onChange={(e) =>
                  setImportMapping((m) => ({ ...m, nameColumn: Number(e.target.value) }))
                }
                className="w-full px-3 py-2 border border-slate-300 rounded-lg"
              >
                {importPreview.headers.map((h, i) => (
                  <option key={i} value={i}>
                    {h}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Description (optional)</label>
              <select
                value={importMapping.descriptionColumn ?? ""}
                onChange={(e) =>
                  setImportMapping((m) => ({
                    ...m,
                    descriptionColumn: e.target.value === "" ? null : Number(e.target.value),
                  }))
                }
                className="w-full px-3 py-2 border border-slate-300 rounded-lg"
              >
                <option value="">— Don&apos;t import —</option>
                {importPreview.headers.map((h, i) => (
                  <option key={i} value={i}>
                    {h}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Price</label>
              <select
                value={importMapping.priceColumn}
                onChange={(e) =>
                  setImportMapping((m) => ({ ...m, priceColumn: Number(e.target.value) }))
                }
                className="w-full px-3 py-2 border border-slate-300 rounded-lg"
              >
                {importPreview.headers.map((h, i) => (
                  <option key={i} value={i}>
                    {h}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {importPreview.sampleRows.length > 0 && (
            <div>
              <p className="text-sm font-medium text-slate-700 mb-2">Preview</p>
              <div className="overflow-x-auto scrollbar-autohide border border-slate-200 rounded-lg">
                <table className="min-w-full text-sm">
                  <thead>
                    <tr className="bg-slate-50">
                      {importPreview.headers.map((h, i) => (
                        <th key={i} className="px-3 py-2 text-left font-medium text-slate-700">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {importPreview.sampleRows.map((row, ri) => (
                      <tr key={ri} className="border-t border-slate-100">
                        {importPreview.headers.map((_, ci) => (
                          <td key={ci} className="px-3 py-2 text-slate-600">
                            {row[ci] ?? "—"}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <button
            onClick={handleConfirmImport}
            disabled={importing}
            className="px-4 py-2 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 disabled:opacity-50 font-medium"
          >
            {importing ? "Importing..." : "Import"}
          </button>
        </div>
      )}

      {importResult && (
        <div className="mb-6 p-4 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 flex justify-between items-start gap-4">
          <div>
            <p className="font-medium">
              Imported {importResult.created} service{importResult.created !== 1 ? "s" : ""}.
            </p>
            {importResult.errors && importResult.errors.length > 0 && (
              <ul className="mt-2 text-sm list-disc list-inside">
                {importResult.errors.map((e) => (
                  <li key={e.row}>
                    Row {e.row}: {e.message}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <button
            type="button"
            onClick={() => setImportResult(null)}
            className="text-emerald-600 hover:text-emerald-800"
            aria-label="Dismiss"
          >
            ×
          </button>
        </div>
      )}

      <CatalogChips texts={chipTexts} selected={selectedChip} onSelect={setSelectedChip} />

      <div className="max-md:overflow-hidden max-md:rounded-xl max-md:border max-md:border-surface-border max-md:bg-surface max-md:divide-y max-md:divide-surface-border-subtle md:space-y-4">
        {visibleServices.length === 0 && !showAddForm ? (
          <p className="text-slate-500 py-8 max-md:px-4">
            {services.length > 0
              ? "No services match this filter."
              : searchQuery
                ? `No services match "${searchQuery}".`
                : "No services yet. Add one to get started."}
          </p>
        ) : (
          visibleServices.map((s) => (
            <div key={s.id}>
            {/* Phone row, like the native app: tap to open the service. */}
            <button
              type="button"
              onClick={() => {
                startEdit(s);
                setSheet("edit");
              }}
              className="md:hidden flex w-full items-center gap-3 px-4 py-3.5 text-left active:bg-subtle-bg touch-manipulation"
            >
              <span className="min-w-0 flex-1">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-semibold text-text-heading">{s.name}</span>
                  {s.isHidden && (
                    <span className="flex-shrink-0 rounded bg-amber-50 px-1.5 py-0.5 text-xs font-medium text-amber-700 border border-amber-200">
                      Hidden
                    </span>
                  )}
                  {s.isSystem && (
                    <span className="flex-shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-xs font-medium text-slate-600">
                      Auto
                    </span>
                  )}
                </span>
                {firstDescriptionLine(s.description) && (
                  <span className="mt-0.5 block truncate text-sm text-text-secondary">
                    {firstDescriptionLine(s.description)}
                  </span>
                )}
              </span>
              <Price amount={Number(s.price)} variant="inline" className="flex-shrink-0" />
            </button>
            <div className="hidden md:block border border-slate-200 rounded-lg p-4 shadow-sm bg-white">
              <div className="flex items-start justify-between gap-4">
                {editing !== s.id ? (
                  <>
                    <div className="flex-1 min-w-0">
                      <h3 className="font-semibold text-slate-900 flex flex-wrap items-center gap-2">
                        <ServiceName name={s.name} />
                        {s.isSystem && (
                          <span className="text-xs font-medium px-2 py-0.5 rounded bg-slate-100 text-slate-600">
                            Auto
                          </span>
                        )}
                        {s.isHidden && (
                          <span className="text-xs font-medium px-2 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200">
                            Hidden
                          </span>
                        )}
                      </h3>
                      <div className="mt-2">
                        <Price amount={Number(s.price)} />
                      </div>
                      {(s.description?.trim() ?? "") !== "" && (
                        <div className="mt-3">
                          <button
                            type="button"
                            onClick={() => toggleExpanded(s.id)}
                            className="flex items-center gap-2 text-sm font-medium text-blue-600 hover:text-blue-700 focus:outline-none"
                            aria-expanded={expandedServiceIds.has(s.id)}
                          >
                            <span>
                              {expandedServiceIds.has(s.id) ? "Hide" : "Show"} what&apos;s included
                            </span>
                            <svg
                              className={`w-4 h-4 transition-transform ${expandedServiceIds.has(s.id) ? "rotate-180" : ""}`}
                              fill="none"
                              stroke="currentColor"
                              viewBox="0 0 24 24"
                            >
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                            </svg>
                          </button>
                          {expandedServiceIds.has(s.id) && (
                            <ul className="mt-2 pl-5 text-sm text-slate-600 space-y-1 list-disc">
                              {s.description!
                                .split(/\r?\n/)
                                .filter((line) => line.trim())
                                .map((line, i) => (
                                  <li key={i} className="whitespace-pre-wrap">
                                    {line.trim().replace(/^[-•*]\s*/, "")}
                                  </li>
                                ))}
                            </ul>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="flex flex-wrap justify-end gap-2 flex-shrink-0">
                      {!s.isSystem && (
                        <RowActionButton
                          variant={s.isHidden ? "show" : "hide"}
                          onClick={() => handleToggleHidden(s.id, !!s.isHidden)}
                          title={s.isHidden ? "Show to customers" : "Hide from customers"}
                        >
                          {s.isHidden ? "Show" : "Hide"}
                        </RowActionButton>
                      )}
                      <RowActionButton variant="edit" onClick={() => startEdit(s)}>
                        Edit
                      </RowActionButton>
                      {!s.isSystem && (
                        <RowActionButton variant="delete" onClick={() => handleDelete(s.id, s.name)}>
                          Delete
                        </RowActionButton>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="flex-1 space-y-3">
                    <div>
                      <label className="block text-sm font-medium text-slate-700 mb-1">Name</label>
                      <input
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        className="w-full px-4 py-2 border border-slate-300 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-slate-700 mb-1">Description</label>
                      <textarea
                        value={editDescription}
                        onChange={(e) => setEditDescription(e.target.value)}
                        rows={2}
                        className="w-full px-4 py-2 border border-slate-300 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-slate-700 mb-1">Price ($)</label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={editPrice}
                        onChange={(e) => setEditPrice(e.target.value)}
                        className="w-full px-4 py-2 border border-slate-300 rounded-lg"
                      />
                    </div>
                    <div className="flex gap-2">
                      <button
                        onClick={saveEdit}
                        disabled={false}
                        className="text-sm px-3 py-1 bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50"
                      >
                        Save
                      </button>
                      <button
                        onClick={cancelEdit}
                        className="text-sm text-slate-600 hover:underline"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
            </div>
          ))
        )}
      </div>

      {sheet && (
        <ServiceSheet
          mode={sheet}
          name={sheet === "new" ? newName : editName}
          description={sheet === "new" ? newDescription : editDescription}
          price={sheet === "new" ? newPrice : editPrice}
          onNameChange={sheet === "new" ? setNewName : setEditName}
          onDescriptionChange={sheet === "new" ? setNewDescription : setEditDescription}
          onPriceChange={sheet === "new" ? setNewPrice : setEditPrice}
          service={sheet === "edit" ? services.find((x) => x.id === editing) : undefined}
          onSave={() => {
            if (sheet === "new") handleAdd();
            else saveEdit();
            setSheet(null);
          }}
          onClose={() => {
            if (sheet === "new") {
              setNewName("");
              setNewDescription("");
              setNewPrice("");
            } else {
              cancelEdit();
            }
            setSheet(null);
          }}
          onToggleHidden={(svc) => handleToggleHidden(svc.id, !!svc.isHidden)}
          onDelete={(svc) => {
            cancelEdit();
            setSheet(null);
            handleDelete(svc.id, svc.name);
          }}
        />
      )}
    </div>
  );
}

function firstDescriptionLine(description: string | null): string {
  const line = (description ?? "").split(/\r?\n/).find((l) => l.trim()) ?? "";
  return line.trim().replace(/^[-•*]\s*/, "");
}

/** Bottom sheet for adding or editing a service on phones. */
function ServiceSheet({
  mode,
  name,
  description,
  price,
  onNameChange,
  onDescriptionChange,
  onPriceChange,
  service,
  onSave,
  onClose,
  onToggleHidden,
  onDelete,
}: {
  mode: "new" | "edit";
  name: string;
  description: string;
  price: string;
  onNameChange: (v: string) => void;
  onDescriptionChange: (v: string) => void;
  onPriceChange: (v: string) => void;
  service?: Service;
  onSave: () => void;
  onClose: () => void;
  onToggleHidden: (s: Service) => void;
  onDelete: (s: Service) => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [onClose]);

  const fieldClass =
    "w-full rounded-lg border border-input-border bg-input-bg px-3.5 py-2.5 text-base text-foreground focus:border-amber-500 focus:outline-none focus:ring-2 focus:ring-amber-500/20";

  return (
    <div className="fixed inset-0 z-[60] flex flex-col justify-end md:hidden" role="dialog" aria-modal="true" aria-labelledby="service-sheet-title">
      <button type="button" aria-label="Close" className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div className="relative max-h-[90dvh] overflow-y-auto overscroll-contain rounded-t-2xl bg-surface pb-[calc(1rem+env(safe-area-inset-bottom,0px))] shadow-float">
        <div className="sticky top-0 z-10 flex items-center justify-between border-b border-surface-border bg-surface px-4 py-3">
          <h2 id="service-sheet-title" className="text-lg font-bold text-text-heading">
            {mode === "new" ? "New service" : "Edit service"}
          </h2>
          <button type="button" onClick={onClose} aria-label="Close" className="-mr-2 rounded-lg p-2 text-text-tertiary active:bg-subtle-bg">
            <svg className="h-6 w-6" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="space-y-4 px-4 pt-4">
          <label className="block">
            <span className="mb-1 block text-sm font-medium text-text-secondary">Name</span>
            <input
              value={name}
              onChange={(e) => onNameChange(e.target.value)}
              placeholder="e.g. Full Service"
              className={fieldClass}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-sm font-medium text-text-secondary">What&apos;s included</span>
            <textarea
              value={description}
              onChange={(e) => onDescriptionChange(e.target.value)}
              rows={4}
              placeholder="One item per line"
              className={fieldClass}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-sm font-medium text-text-secondary">Price ($)</span>
            <input
              type="number"
              inputMode="decimal"
              step="0.01"
              min="0"
              value={price}
              onChange={(e) => onPriceChange(e.target.value)}
              placeholder="0.00"
              className={fieldClass}
            />
          </label>

          <button
            type="button"
            onClick={onSave}
            disabled={!name.trim()}
            className="w-full rounded-lg bg-amber-500 py-3 font-semibold text-white active:bg-amber-600 disabled:opacity-50 touch-manipulation"
          >
            {mode === "new" ? "Add service" : "Save"}
          </button>

          {mode === "edit" && service && !service.isSystem && (
            <div className="flex gap-3 border-t border-surface-border-subtle pt-4">
              <button
                type="button"
                onClick={() => onToggleHidden(service)}
                className="flex-1 rounded-lg border border-surface-border py-2.5 text-sm font-semibold text-text-secondary active:bg-subtle-bg touch-manipulation"
              >
                {service.isHidden ? "Show to customers" : "Hide from customers"}
              </button>
              <button
                type="button"
                onClick={() => onDelete(service)}
                className="flex-1 rounded-lg border border-red-200 bg-red-50 py-2.5 text-sm font-semibold text-red-700 active:bg-red-100 touch-manipulation dark:border-red-900/50 dark:bg-red-900/20 dark:text-red-300"
              >
                Delete
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
