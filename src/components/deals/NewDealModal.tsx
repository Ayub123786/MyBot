import { useState } from "react";
import { X } from "lucide-react";

import { Select } from "@/components/Select";

interface NewDealForm {
  targetCompany: string;
  sector: string;
  stage: string;
  leadPartner: string;
  valuationUsd: number;
  targetCheckSizeUsd: number;
  thesisSummary: string;
  allowedModels: string[];
}

const INITIAL_FORM: NewDealForm = {
  targetCompany: "",
  sector: "Enterprise Software & AI",
  stage: "Series A",
  leadPartner: "Investment Lead",
  valuationUsd: 40000000,
  targetCheckSizeUsd: 8000000,
  thesisSummary: "",
  allowedModels: [],
};

const PERMITTED_MODELS = [
  { id: "claude-3-7-sonnet", label: "Claude 3.7 Sonnet" },
  { id: "claude-3-5-sonnet", label: "Claude 3.5 Sonnet" },
  { id: "gpt-4o", label: "GPT-4o" },
  { id: "local-ollama", label: "Local Ollama" },
];

export interface NewDealModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: (dealId?: string) => Promise<void> | void;
}

/** Modal dialog for creating a new isolated investment deal workspace. */
export function NewDealModal({ open, onClose, onCreated }: NewDealModalProps) {
  const [form, setForm] = useState<NewDealForm>(INITIAL_FORM);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const handleClose = () => {
    setError(null);
    onClose();
  };

  const handleCreate = async () => {
    const company = form.targetCompany.trim();
    if (!company) {
      setError("Target Company Name is required.");
      return;
    }
    setCreating(true);
    setError(null);
    try {
      const res = await fetch("/api/deals", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: company,
          company,
          ...form,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || `Failed to create deal (${res.status})`);
        return;
      }
      setForm(INITIAL_FORM);
      onClose();
      await onCreated(data?.deal?.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error while creating deal.");
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-2xl border border-edge bg-surface p-6 shadow-xl">
        <div className="flex items-center justify-between border-b border-edge/60 pb-3">
          <h3 className="font-semibold text-ink text-base">New Investment Deal</h3>
          <button
            type="button"
            onClick={handleClose}
            className="text-ink-muted hover:text-ink"
          >
            <X size={18} />
          </button>
        </div>

        <div className="mt-4 space-y-3.5 text-xs">
          <div>
            <label className="block font-medium text-ink">Target Company Name</label>
            <input
              type="text"
              placeholder="e.g. ApexFlow AI"
              value={form.targetCompany}
              onChange={(e) => setForm({ ...form, targetCompany: e.target.value })}
              className="mt-1 w-full rounded-lg border border-edge bg-raised px-3 py-2 text-ink focus:outline-none focus:ring-1 focus:ring-accent"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-ink">Stage</label>
              <Select value={form.stage} onChange={(e) => setForm({ ...form, stage: e.target.value })} className="mt-1 w-full">
                <option value="Seed">Seed</option>
                <option value="Series A">Series A</option>
                <option value="Series B">Series B</option>
                <option value="Growth">Growth</option>
                <option value="Buyout">Buyout</option>
                <option value="PE">Private Equity</option>
              </Select>
            </div>

            <div>
              <label className="block font-medium text-ink">Sector</label>
              <input
                type="text"
                value={form.sector}
                onChange={(e) => setForm({ ...form, sector: e.target.value })}
                className="mt-1 w-full rounded-lg border border-edge bg-raised px-3 py-2 text-ink focus:outline-none focus:ring-1 focus:ring-accent"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-ink">Target Valuation (USD)</label>
              <input
                type="number"
                value={form.valuationUsd}
                onChange={(e) => setForm({ ...form, valuationUsd: Number(e.target.value) })}
                className="mt-1 w-full rounded-lg border border-edge bg-raised px-3 py-2 text-ink focus:outline-none focus:ring-1 focus:ring-accent"
              />
            </div>

            <div>
              <label className="block font-medium text-ink">Check Size (USD)</label>
              <input
                type="number"
                value={form.targetCheckSizeUsd}
                onChange={(e) => setForm({ ...form, targetCheckSizeUsd: Number(e.target.value) })}
                className="mt-1 w-full rounded-lg border border-edge bg-raised px-3 py-2 text-ink focus:outline-none focus:ring-1 focus:ring-accent"
              />
            </div>
          </div>

          <div>
            <label className="block font-medium text-ink">Thesis & Summary</label>
            <textarea
              rows={3}
              placeholder="Outline the core investment thesis..."
              value={form.thesisSummary}
              onChange={(e) => setForm({ ...form, thesisSummary: e.target.value })}
              className="mt-1 w-full rounded-lg border border-edge bg-raised px-3 py-2 text-ink focus:outline-none focus:ring-1 focus:ring-accent"
            />
          </div>

          <div>
            <label className="block font-medium text-ink mb-1.5">Permitted Models Policy (Optional Whitelist)</label>
            <div className="grid grid-cols-2 gap-2">
              {PERMITTED_MODELS.map((m) => {
                const isChecked = form.allowedModels.includes(m.id);
                return (
                  <label key={m.id} className="flex items-center gap-2 rounded border border-edge bg-raised/40 p-2 cursor-pointer text-xs">
                    <input
                      type="checkbox"
                      checked={isChecked}
                      onChange={() => {
                        const next = isChecked
                          ? form.allowedModels.filter((x) => x !== m.id)
                          : [...form.allowedModels, m.id];
                        setForm({ ...form, allowedModels: next });
                      }}
                      className="rounded text-accent focus:ring-accent"
                    />
                    <span className="text-ink truncate">{m.label}</span>
                  </label>
                );
              })}
            </div>
          </div>
        </div>

        {error && (
          <div className="mt-4 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-400">
            {error}
          </div>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            disabled={creating}
            onClick={handleClose}
            className="rounded-lg border border-edge px-3.5 py-1.5 font-medium text-ink-secondary text-xs hover:text-ink disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={creating || !form.targetCompany.trim()}
            onClick={handleCreate}
            className="rounded-lg bg-accent px-4 py-1.5 font-medium text-black text-xs hover:opacity-90 disabled:opacity-50"
          >
            {creating ? "Creating..." : "Create Deal Workspace"}
          </button>
        </div>
      </div>
    </div>
  );
}
