"use client";

import { useState, useEffect, useRef, useMemo } from "react";
import { Price } from "@/components/ui/Price";
import { RowActionButton } from "@/components/ui/RowActionButton";
import { CatalogPageSkeleton } from "@/components/ui/Skeleton";
import { CatalogChips } from "@/components/ui/CatalogChips";
import { matchesCatalogChip } from "@/lib/catalog-chips";
import { priceFromCost } from "@/lib/product-price";
import {
  ProductPricingFields,
  ShopMarkupControl,
  effectiveMarkup,
  type PricingMode,
} from "@/components/products/ProductPricingFields";
import { useConfirm } from "@/components/ui/ConfirmDialog";

const SUPPLIER_OPTIONS = ["Amazon", "Performance Bike", "Other"];

interface Product {
  id: string;
  name: string;
  description: string | null;
  imageUrl: string | null;
  /** What customers pay. */
  price: number;
  /** What the shop pays; null when the price was set by hand. */
  cost: number | null;
  /** This product's own markup; null follows the shop's. */
  markupPercent: number | null;
  stockQuantity: number;
  lowStockThreshold: number | null;
  supplier: string | null;
}

function toNumberOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "string" ? parseFloat(v) : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Decimal columns arrive from the API as strings. */
function normalizeProduct(p: Record<string, unknown>): Product {
  return {
    ...(p as unknown as Product),
    price: toNumberOrNull(p.price) ?? 0,
    cost: toNumberOrNull(p.cost),
    markupPercent: toNumberOrNull(p.markupPercent),
    stockQuantity:
      typeof p.stockQuantity === "string" ? parseInt(p.stockQuantity, 10) : Number(p.stockQuantity ?? 0),
  };
}

/** Blank means no alert. */
function parseThreshold(value: string): number | null {
  const n = parseInt(value, 10);
  return Number.isNaN(n) || n < 0 ? null : n;
}

function isLow(p: Product): boolean {
  return p.lowStockThreshold != null && p.stockQuantity <= p.lowStockThreshold;
}

export default function ProductsPage() {
  const { confirm, confirmDialog } = useConfirm();
  const [products, setProducts] = useState<Product[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editImageUrl, setEditImageUrl] = useState("");
  const [editPrice, setEditPrice] = useState("");
  const [editPricingMode, setEditPricingMode] = useState<PricingMode>("cost");
  const [editCost, setEditCost] = useState("");
  const [editMarkup, setEditMarkup] = useState("");
  const [shopMarkup, setShopMarkup] = useState(0);
  const [markupNotice, setMarkupNotice] = useState<string | null>(null);
  const [newMarkup, setNewMarkup] = useState("");
  const [editStockQuantity, setEditStockQuantity] = useState("");
  const [editLowStockThreshold, setEditLowStockThreshold] = useState("");
  const [editSupplier, setEditSupplier] = useState("");
  const [showAddForm, setShowAddForm] = useState(false);
  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [newImageUrl, setNewImageUrl] = useState("");
  const [newPrice, setNewPrice] = useState("");
  const [newStockQuantity, setNewStockQuantity] = useState("");
  const [newLowStockThreshold, setNewLowStockThreshold] = useState("");
  const [lowOnly, setLowOnly] = useState(false);
  const [newSupplier, setNewSupplier] = useState("");
  const [uploading, setUploading] = useState(false);
  const uploadGeneration = useRef(0);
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
    stockQuantityColumn: 3 as number | null,
    supplierColumn: 4 as number | null,
  });
  const [firstRowIsHeader, setFirstRowIsHeader] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedChip, setSelectedChip] = useState<string | null>(null);
  const [actionsOpen, setActionsOpen] = useState(false);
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

  useEffect(() => {
    const url = searchQuery
      ? `/api/products?q=${encodeURIComponent(searchQuery)}`
      : "/api/products";
    fetch(url)
      .then((res) => res.json())
      .then((data) => {
        setProducts((Array.isArray(data) ? data : []).map(normalizeProduct));
      })
      .finally(() => setLoading(false));
  }, [searchQuery]);

  useEffect(() => {
    fetch("/api/settings/product-markup", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data && typeof data.markupPercent === "number") setShopMarkup(data.markupPercent);
      })
      .catch(() => {});
  }, []);

  const chipTexts = useMemo(
    () => products.map((p) => `${p.name} ${p.description ?? ""}`),
    [products]
  );
  const lowStockCount = useMemo(() => products.filter(isLow).length, [products]);
  const visibleProducts = useMemo(() => {
    const chipped = selectedChip
      ? products.filter((_, i) => matchesCatalogChip(selectedChip, chipTexts[i]))
      : products;
    return lowOnly ? chipped.filter(isLow) : chipped;
  }, [products, chipTexts, selectedChip, lowOnly]);
  // Nothing left to show under the filter: drop it rather than strand an empty list.
  useEffect(() => {
    if (lowOnly && lowStockCount === 0) setLowOnly(false);
  }, [lowOnly, lowStockCount]);

  const startEdit = (product: Product) => {
    uploadGeneration.current++;
    setUploading(false);
    setEditing(product.id);
    setEditName(product.name);
    setEditDescription(product.description ?? "");
    setEditImageUrl(product.imageUrl ?? "");
    setEditPrice(String(product.price));
    setEditPricingMode(product.cost === null ? "fixed" : "cost");
    setEditCost(product.cost === null ? "" : String(product.cost));
    setEditMarkup(product.markupPercent === null ? "" : String(product.markupPercent));
    setEditStockQuantity(String(product.stockQuantity));
    setEditLowStockThreshold(
      product.lowStockThreshold == null ? "" : String(product.lowStockThreshold)
    );
    setEditSupplier(product.supplier ?? "");
  };

  const cancelEdit = () => {
    uploadGeneration.current++;
    setUploading(false);
    setEditing(null);
  };

  const saveEdit = async () => {
    if (!editing) return;
    const editingId = editing;
    const snapshot = products;
    const updatedStock = parseInt(editStockQuantity, 10) || 0;
    const updatedThreshold = parseThreshold(editLowStockThreshold);
    const updatedImageUrl = editImageUrl.trim() || null;
    const updatedSupplier = editSupplier.trim() || null;
    const pricedFromCost = editPricingMode === "cost";
    const updatedCost = pricedFromCost ? parseFloat(editCost) || 0 : null;
    const updatedMarkup =
      pricedFromCost && editMarkup.trim() !== "" && Number.isFinite(parseFloat(editMarkup))
        ? parseFloat(editMarkup)
        : null;
    const updatedPrice =
      updatedCost !== null
        ? priceFromCost(updatedCost, effectiveMarkup(editMarkup, shopMarkup))
        : parseFloat(editPrice) || 0;
    const pricingBody = pricedFromCost
      ? { cost: updatedCost, markupPercent: updatedMarkup }
      : { cost: null, price: updatedPrice };

    setProducts((prev) =>
      prev.map((p) =>
        p.id === editingId
          ? {
              ...p,
              name: editName,
              description: editDescription || null,
              imageUrl: updatedImageUrl,
              price: updatedPrice,
              cost: updatedCost,
              markupPercent: updatedMarkup,
              stockQuantity: updatedStock,
              lowStockThreshold: updatedThreshold,
              supplier: updatedSupplier,
            }
          : p
      )
    );
    setEditing(null);
    setEditImageUrl("");

    fetch(`/api/products/${editingId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: editName,
        description: editDescription || null,
        imageUrl: updatedImageUrl,
        ...pricingBody,
        stockQuantity: updatedStock,
        lowStockThreshold: updatedThreshold,
        supplier: updatedSupplier,
      }),
    })
      .then(async (res) => {
        if (res.ok) {
          const updated = normalizeProduct(await res.json());
          setProducts((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
        } else {
          setProducts(snapshot);
          setEditing(editingId);
          const err = await res.json();
          alert(err.error || "Failed to save");
        }
      })
      .catch(() => {
        setProducts(snapshot);
        setEditing(editingId);
        alert("Failed to save product");
      });
  };

  const handleAdd = async () => {
    if (!newName.trim()) return;
    const tempId = `temp-${Date.now()}`;
    const cost = parseFloat(newPrice) || 0;
    const ownMarkup =
      newMarkup.trim() !== "" && Number.isFinite(parseFloat(newMarkup)) ? parseFloat(newMarkup) : null;
    const optimistic: Product = {
      id: tempId,
      name: newName.trim(),
      description: newDescription.trim() || null,
      imageUrl: newImageUrl.trim() || null,
      price: priceFromCost(cost, ownMarkup ?? shopMarkup),
      cost,
      markupPercent: ownMarkup,
      stockQuantity: parseInt(newStockQuantity, 10) || 0,
      lowStockThreshold: parseThreshold(newLowStockThreshold),
      supplier: newSupplier.trim() || null,
    };
    setNewMarkup("");

    setProducts((prev) => [...prev, optimistic]);
    setShowAddForm(false);
    setNewName("");
    setNewDescription("");
    setNewImageUrl("");
    setNewPrice("");
    setNewStockQuantity("");
    setNewLowStockThreshold("");
    setNewSupplier("");

    fetch("/api/products", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: optimistic.name,
        description: optimistic.description,
        imageUrl: optimistic.imageUrl,
        cost: optimistic.cost,
        markupPercent: optimistic.markupPercent,
        stockQuantity: optimistic.stockQuantity,
        lowStockThreshold: optimistic.lowStockThreshold,
        supplier: optimistic.supplier,
      }),
    })
      .then(async (res) => {
        if (res.ok) {
          const created = normalizeProduct(await res.json());
          setProducts((prev) => prev.map((p) => (p.id === tempId ? created : p)));
        } else {
          setProducts((prev) => prev.filter((p) => p.id !== tempId));
          const err = await res.json();
          alert(err.error || "Failed to create");
        }
      })
      .catch(() => {
        setProducts((prev) => prev.filter((p) => p.id !== tempId));
        alert("Failed to create product");
      });
  };

  const handleImageUpload = async (
    file: File,
    setImageUrl: (url: string) => void
  ) => {
    const gen = ++uploadGeneration.current;
    setUploading(true);
    try {
      const formData = new FormData();
      formData.append("file", file);
      const res = await fetch("/api/products/upload", {
        method: "POST",
        body: formData,
      });
      const data = await res.json();
      if (gen !== uploadGeneration.current) return;
      if (res.ok && data.url) {
        setImageUrl(data.url);
      } else {
        alert(data.error || "Upload failed");
      }
    } catch {
      if (gen !== uploadGeneration.current) return;
      alert("Upload failed");
    } finally {
      if (gen === uploadGeneration.current) {
        setUploading(false);
      }
    }
  };

  const handleDelete = async (id: string, name: string) => {
    if (
      !(await confirm({
        title: "Delete product?",
        message: `Delete "${name}"? This removes it from your catalog.`,
        confirmLabel: "Delete product",
      }))
    )
      return;
    const snapshot = products;
    setProducts((prev) => prev.filter((p) => p.id !== id));

    fetch(`/api/products/${id}`, { method: "DELETE" })
      .then(async (res) => {
        if (!res.ok) {
          setProducts(snapshot);
          const err = await res.json();
          alert(err.error || "Failed to delete");
        }
      })
      .catch(() => {
        setProducts(snapshot);
        alert("Failed to delete product");
      });
  };

  const handleExport = () => {
    // "cost" so a re-import (which adds markup to this column) doesn't mark up twice.
    const headers = ["name", "description", "cost", "stockQuantity", "supplier"];
    const rows = products.map((p) =>
      [
        p.name,
        p.description ?? "",
        String(p.cost ?? p.price),
        String(p.stockQuantity),
        p.supplier ?? "",
      ]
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
    a.download = `products-${new Date().toISOString().slice(0, 10)}.csv`;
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
      const res = await fetch("/api/products/import/preview", {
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
          priceColumn: colCount >= 2 ? Math.min(2, colCount - 1) : 0,
          stockQuantityColumn: colCount >= 4 ? 3 : null,
          supplierColumn: colCount >= 5 ? 4 : null,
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
      const res = await fetch("/api/products/import", { method: "POST", body: formData });
      const data = await res.json();
      if (res.ok) {
        setImportResult({ created: data.created, errors: data.errors });
        setImportPreview(null);
        fetch("/api/products")
          .then((r) => r.json())
          .then((d) => {
            setProducts((Array.isArray(d) ? d : []).map(normalizeProduct));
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

  if (loading) {
    return <CatalogPageSkeleton titleWidth="w-36" variant="cards" label="Loading products" />;
  }

  return (
    <div className="w-full min-w-0">
      {confirmDialog}
      <h1 className="text-2xl font-bold text-blue-900 mb-2">Product Inventory</h1>
      <p className="text-slate-600 mb-6">
        Track products you purchase for bike installations—parts, accessories,
        and supplies. Record where you buy from (e.g. Amazon, Performance Bike)
        and keep inventory counts. Enter what each part costs you; customers
        pay that plus your markup.{" "}
        <span className="text-slate-500">
          Import from CSV or Excel. Map columns to name, description (optional),
          cost, stock quantity, and supplier.
        </span>
      </p>

      <ShopMarkupControl
        markup={shopMarkup}
        onSaved={async (markup, repriced) => {
          setShopMarkup(markup);
          setMarkupNotice(
            repriced > 0
              ? `Saved. ${repriced} ${repriced === 1 ? "product was" : "products were"} re-priced.`
              : "Saved."
          );
          const res = await fetch(
            searchQuery ? `/api/products?q=${encodeURIComponent(searchQuery)}` : "/api/products"
          );
          if (res.ok) {
            const data = await res.json();
            setProducts((Array.isArray(data) ? data : []).map(normalizeProduct));
          }
        }}
      />
      {markupNotice && (
        <p className="-mt-4 mb-6 text-sm text-emerald-700" role="status">
          {markupNotice}
        </p>
      )}

      <div className="flex flex-wrap gap-3 mb-6 items-center">
        {!showAddForm ? (
          <>
            <button
              onClick={() => {
                setNewName("");
                setNewDescription("");
                setNewImageUrl("");
                setNewPrice("");
                setNewStockQuantity("");
                setNewSupplier("");
                uploadGeneration.current++;
                setUploading(false);
                setShowAddForm(true);
              }}
              className="px-4 py-2 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 transition-colors font-medium"
            >
              + Add Product
            </button>
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search by name, description, or supplier..."
              className="w-48 sm:w-56 px-3 py-2 border border-slate-300 rounded-lg focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 outline-none"
            />
            <div className="ml-auto relative" ref={actionsRef}>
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
                        "name,description,cost,stockQuantity,supplier\nChain Lube,Wet lubricant for chains,12.99,24,Amazon\nBrake Pads,Metallic brake pads,45.00,10,Performance Bike";
                      const blob = new Blob([csv], { type: "text/csv" });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement("a");
                      a.href = url;
                      a.download = "products-template.csv";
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
            <h3 className="font-semibold text-slate-900">New Product</h3>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">
                Name
              </label>
              <input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                className="w-full px-4 py-2 border border-slate-300 rounded-lg"
                placeholder="e.g. Bike Pump, Chain Lube"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">
                Description
              </label>
              <textarea
                value={newDescription}
                onChange={(e) => setNewDescription(e.target.value)}
                rows={2}
                className="w-full px-4 py-2 border border-slate-300 rounded-lg"
                placeholder="Brief description of the product"
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">
                  Supplier
                </label>
                <input
                  list="supplier-list"
                  value={newSupplier}
                  onChange={(e) => setNewSupplier(e.target.value)}
                  className="w-full px-4 py-2 border border-slate-300 rounded-lg"
                  placeholder="e.g. Amazon, Performance Bike"
                />
                <datalist id="supplier-list">
                  {SUPPLIER_OPTIONS.map((s) => (
                    <option key={s} value={s} />
                  ))}
                </datalist>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">
                  Stock quantity
                </label>
                <input
                  type="number"
                  min="0"
                  value={newStockQuantity}
                  onChange={(e) => setNewStockQuantity(e.target.value)}
                  className="w-full px-4 py-2 border border-slate-300 rounded-lg"
                  placeholder="0"
                />
              </div>
              <div className="sm:col-span-2">
                <label
                  htmlFor="new-low-stock"
                  className="block text-sm font-medium text-slate-700 mb-1"
                >
                  Alert me when stock is at or below
                </label>
                <input
                  id="new-low-stock"
                  type="number"
                  min="0"
                  value={newLowStockThreshold}
                  onChange={(e) => setNewLowStockThreshold(e.target.value)}
                  className="w-full sm:w-40 px-4 py-2 border border-slate-300 rounded-lg"
                  placeholder="No alert"
                />
                <p className="mt-1 text-xs text-slate-500">
                  Staff get a notification and email when jobs use it down to this number. Leave blank for no alert.
                </p>
              </div>
            </div>
            <ProductPricingFields
              mode="cost"
              cost={newPrice}
              markup={newMarkup}
              fixedPrice=""
              shopMarkup={shopMarkup}
              onCostChange={setNewPrice}
              onMarkupChange={setNewMarkup}
            />
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">
                Image
              </label>
              <div className="flex items-center gap-4">
                {newImageUrl ? (
                  <div className="flex items-center gap-3">
                    <div className="w-16 h-16 rounded-lg overflow-hidden bg-slate-100 flex-shrink-0">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        key={newImageUrl}
                        src={newImageUrl}
                        alt="Preview"
                        className="w-full h-full object-cover"
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <span className="text-sm text-slate-600">Image selected</span>
                      <button
                        type="button"
                        onClick={() => setNewImageUrl("")}
                        className="text-sm text-red-600 hover:underline"
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                ) : (
                  <label className="flex flex-col items-center justify-center w-full h-24 border-2 border-dashed border-slate-300 rounded-lg cursor-pointer hover:bg-slate-50 transition-colors">
                    <input
                      type="file"
                      accept="image/jpeg,image/png,image/gif,image/webp"
                      className="hidden"
                      disabled={uploading}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) handleImageUpload(f, setNewImageUrl);
                        e.target.value = "";
                      }}
                    />
                    <span className="text-sm text-slate-500">
                      {uploading ? "Uploading..." : "Choose image from computer"}
                    </span>
                  </label>
                )}
              </div>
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
                  setNewImageUrl("");
                  setNewPrice("");
                  setNewStockQuantity("");
                  setNewSupplier("");
                  uploadGeneration.current++;
                  setUploading(false);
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
                    const res = await fetch("/api/products/import/preview", {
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
                        priceColumn: colCount >= 2 ? Math.min(2, colCount - 1) : 0,
                        stockQuantityColumn: colCount >= 4 ? 3 : null,
                        supplierColumn: colCount >= 5 ? 4 : null,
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

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Product name</label>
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
              <label className="block text-sm font-medium text-slate-700 mb-1">
                Description (optional)
              </label>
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
              <label className="block text-sm font-medium text-slate-700 mb-1">Cost (your price)</label>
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
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">
                Stock quantity (optional)
              </label>
              <select
                value={importMapping.stockQuantityColumn ?? ""}
                onChange={(e) =>
                  setImportMapping((m) => ({
                    ...m,
                    stockQuantityColumn: e.target.value === "" ? null : Number(e.target.value),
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
              <label className="block text-sm font-medium text-slate-700 mb-1">
                Supplier (optional)
              </label>
              <select
                value={importMapping.supplierColumn ?? ""}
                onChange={(e) =>
                  setImportMapping((m) => ({
                    ...m,
                    supplierColumn: e.target.value === "" ? null : Number(e.target.value),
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
              Imported {importResult.created} product{importResult.created !== 1 ? "s" : ""}.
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

      {lowStockCount > 0 && (
        <div className="mb-4 p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm font-medium">
            {lowStockCount === 1
              ? "1 product is running low."
              : `${lowStockCount} products are running low.`}
          </p>
          <button
            type="button"
            onClick={() => setLowOnly((v) => !v)}
            aria-pressed={lowOnly}
            className="text-sm font-medium px-3 py-1.5 rounded-md bg-white border border-amber-300 hover:bg-amber-100"
          >
            {lowOnly ? "Show all products" : "Show only low stock"}
          </button>
        </div>
      )}

      <CatalogChips texts={chipTexts} selected={selectedChip} onSelect={setSelectedChip} />

      <div className="space-y-4">
        {visibleProducts.length === 0 && !showAddForm ? (
          <p className="text-slate-500 py-8">
            {products.length > 0
              ? "No products match this filter."
              : searchQuery
                ? `No products match "${searchQuery}".`
                : "No products yet. Add one to get started."}
          </p>
        ) : (
          visibleProducts.map((product) => (
            <div
              key={product.id}
              className="border border-slate-200 rounded-lg p-4 bg-white shadow-sm flex gap-4"
            >
              {product.imageUrl ? (
                <div className="flex-shrink-0 w-20 h-20 rounded-lg overflow-hidden bg-slate-100">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    key={product.imageUrl}
                    src={product.imageUrl}
                    alt={product.name}
                    className="w-full h-full object-cover"
                  />
                </div>
              ) : (
                <div className="flex-shrink-0 w-20 h-20 rounded-lg bg-slate-200 flex items-center justify-center text-slate-400 text-xs">
                  No image
                </div>
              )}
              <div className="flex-1 min-w-0">
                {editing !== product.id ? (
                  <>
                    <div className="flex items-start justify-between gap-4">
                      <div>
                        <h3 className="font-semibold text-slate-900">
                          {product.name}
                        </h3>
                        {product.description && (
                          <p className="text-sm text-slate-600 mt-1 whitespace-pre-line">
                            {product.description}
                          </p>
                        )}
                        <div className="mt-2 flex flex-wrap gap-3 text-sm">
                          <Price amount={Number(product.price)} />
                          <span className="text-slate-500">
                            {product.cost !== null
                              ? `Cost $${product.cost.toFixed(2)} + ${product.markupPercent ?? shopMarkup}%${
                                  product.markupPercent !== null ? " (own markup)" : ""
                                }`
                              : "Price set by hand"}
                          </span>
                          <span className="text-slate-500">
                            Stock: {product.stockQuantity}
                          </span>
                          {isLow(product) && (
                            <span
                              className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${
                                product.stockQuantity <= 0
                                  ? "bg-red-100 text-red-800"
                                  : "bg-amber-100 text-amber-800"
                              }`}
                            >
                              {product.stockQuantity <= 0 ? "Out of stock" : "Low stock"}
                            </span>
                          )}
                          {product.supplier && (
                            <span className="text-slate-500">
                              From: {product.supplier}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="flex flex-wrap justify-end gap-2 flex-shrink-0">
                        <RowActionButton variant="edit" onClick={() => startEdit(product)}>
                          Edit
                        </RowActionButton>
                        <RowActionButton
                          variant="delete"
                          onClick={() => handleDelete(product.id, product.name)}
                        >
                          Delete
                        </RowActionButton>
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="space-y-3">
                    <div>
                      <label className="block text-sm font-medium text-slate-700 mb-1">
                        Name
                      </label>
                      <input
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        className="w-full px-4 py-2 border border-slate-300 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-slate-700 mb-1">
                        Description
                      </label>
                      <textarea
                        value={editDescription}
                        onChange={(e) => setEditDescription(e.target.value)}
                        rows={2}
                        className="w-full px-4 py-2 border border-slate-300 rounded-lg"
                      />
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-sm font-medium text-slate-700 mb-1">
                          Supplier
                        </label>
                        <input
                          list="supplier-list-edit"
                          value={editSupplier}
                          onChange={(e) => setEditSupplier(e.target.value)}
                          className="w-full px-4 py-2 border border-slate-300 rounded-lg"
                          placeholder="e.g. Amazon, Performance Bike"
                        />
                        <datalist id="supplier-list-edit">
                          {SUPPLIER_OPTIONS.map((s) => (
                            <option key={s} value={s} />
                          ))}
                        </datalist>
                      </div>
                      <div>
                        <label className="block text-sm font-medium text-slate-700 mb-1">
                          Stock quantity
                        </label>
                        <input
                          type="number"
                          min="0"
                          value={editStockQuantity}
                          onChange={(e) => setEditStockQuantity(e.target.value)}
                          className="w-full px-4 py-2 border border-slate-300 rounded-lg"
                        />
                      </div>
                      <div className="sm:col-span-2">
                        <label
                          htmlFor={`low-stock-${product.id}`}
                          className="block text-sm font-medium text-slate-700 mb-1"
                        >
                          Alert me when stock is at or below
                        </label>
                        <input
                          id={`low-stock-${product.id}`}
                          type="number"
                          min="0"
                          value={editLowStockThreshold}
                          onChange={(e) => setEditLowStockThreshold(e.target.value)}
                          className="w-full sm:w-40 px-4 py-2 border border-slate-300 rounded-lg"
                          placeholder="No alert"
                        />
                        <p className="mt-1 text-xs text-slate-500">
                          Leave blank for no alert.
                        </p>
                      </div>
                    </div>
                    <ProductPricingFields
                      mode={editPricingMode}
                      cost={editCost}
                      markup={editMarkup}
                      fixedPrice={editPrice}
                      shopMarkup={shopMarkup}
                      onModeChange={setEditPricingMode}
                      onCostChange={setEditCost}
                      onMarkupChange={setEditMarkup}
                      onFixedPriceChange={setEditPrice}
                    />
                    <div>
                      <label className="block text-sm font-medium text-slate-700 mb-1">
                        Image
                      </label>
                      <div className="flex items-center gap-4">
                        {editImageUrl ? (
                          <div className="flex items-center gap-3">
                            <div className="w-16 h-16 rounded-lg overflow-hidden bg-slate-100 flex-shrink-0">
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img
                                key={editImageUrl}
                                src={editImageUrl}
                                alt="Preview"
                                className="w-full h-full object-cover"
                              />
                            </div>
                            <div className="flex flex-col gap-1">
                              <span className="text-sm text-slate-600">Image selected</span>
                              <button
                                type="button"
                                onClick={() => setEditImageUrl("")}
                                className="text-sm text-red-600 hover:underline"
                              >
                                Remove
                              </button>
                            </div>
                          </div>
                        ) : null}
                        <label className="flex flex-col items-center justify-center w-full h-20 border-2 border-dashed border-slate-300 rounded-lg cursor-pointer hover:bg-slate-50 transition-colors min-w-[140px]">
                          <input
                            type="file"
                            accept="image/jpeg,image/png,image/gif,image/webp"
                            className="hidden"
                            disabled={uploading}
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              if (f) handleImageUpload(f, setEditImageUrl);
                              e.target.value = "";
                            }}
                          />
                          <span className="text-sm text-slate-500 px-2 text-center">
                            {uploading ? "Uploading..." : editImageUrl ? "Replace" : "Choose image"}
                          </span>
                        </label>
                      </div>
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
          ))
        )}
      </div>
    </div>
  );
}
