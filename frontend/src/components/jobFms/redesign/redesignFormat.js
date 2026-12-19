// Shared helpers for the redesign appeal screens.

export const APPEAL_TEXT_MIN = 10; // must match APPEAL_TEXT_MIN on the backend
export const APPEAL_TEXT_MAX = 1000;

export function fmtDateTime(value) {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export const APPEAL_STATUS_STYLE = {
  pending: { label: "⏳ Appeal pending", className: "bg-amber-100 text-amber-800" },
  accepted: { label: "✅ Accepted — minus removed", className: "bg-green-100 text-green-800" },
  rejected: { label: "❌ Rejected — minus stays", className: "bg-red-100 text-red-800" },
};