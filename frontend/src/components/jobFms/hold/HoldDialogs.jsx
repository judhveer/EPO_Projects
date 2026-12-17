import { useState } from "react";
import api from "../../../lib/api.js";
import { HOLD_REASON_MIN, HOLD_REASON_MAX, deliveryDatePassed } from "./holdRules.js";

// "YYYY-MM-DDTHH:mm" of the browser's local time (the form format the backend
// reads as IST wall time) — used as the earliest allowed new delivery date.
function nowLocalInput() {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}

function DialogShell({ title, children, onClose }) {
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div
        className="w-full max-w-md rounded-xl bg-white p-5 text-gray-800 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="mb-3 text-lg font-bold">{title}</h3>
        {children}
      </div>
    </div>
  );
}

/** Asks for the hold reason and puts the job on hold. */
export function HoldDialog({ job, onClose, onDone }) {
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const length = reason.trim().length;
  const valid = length >= HOLD_REASON_MIN && length <= HOLD_REASON_MAX;

  const submit = async () => {
    if (!valid || saving) return;
    setSaving(true);
    setError("");
    try {
      await api.post(`/api/fms/jobcards/${job.job_no}/hold`, { reason: reason.trim() });
      onDone?.();
      onClose();
    } catch (err) {
      setError(err.response?.data?.message || "Could not put the job on hold.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <DialogShell title={`Put Job #${job.job_no} on hold`} onClose={onClose}>
      <p className="mb-2 text-sm text-gray-600">
        Every timer on this job stops and nobody can work on it until you unhold it.
        The reason is shown to everyone. A job can be held at most 2 times.
      </p>
      <textarea
        autoFocus
        rows={4}
        maxLength={HOLD_REASON_MAX}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        placeholder="Why is this job on hold?"
        className="w-full rounded border p-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-400"
      />
      <div className={`mt-1 text-xs ${length > 0 && length < HOLD_REASON_MIN ? "text-red-600" : "text-gray-500"}`}>
        {length < HOLD_REASON_MIN
          ? `At least ${HOLD_REASON_MIN} characters (${length}/${HOLD_REASON_MIN})`
          : `${length}/${HOLD_REASON_MAX}`}
      </div>
      {error && <div className="mt-2 rounded bg-red-50 p-2 text-sm text-red-700">{error}</div>}
      <div className="mt-4 flex justify-end gap-2">
        <button onClick={onClose} className="rounded px-3 py-1.5 text-sm hover:bg-gray-100">
          Cancel
        </button>
        <button
          onClick={submit}
          disabled={!valid || saving}
          className="rounded bg-amber-500 px-3 py-1.5 text-sm font-semibold text-white hover:bg-amber-600 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {saving ? "Holding…" : "⏸ Put on Hold"}
        </button>
      </div>
    </DialogShell>
  );
}

/** Takes the job off hold; asks for a new delivery date only when the old one has passed. */
export function UnholdDialog({ job, onClose, onDone }) {
  const needsDate = deliveryDatePassed(job);
  const [newDate, setNewDate] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const valid = !needsDate || (newDate && new Date(newDate).getTime() > Date.now());

  const submit = async () => {
    if (!valid || saving) return;
    setSaving(true);
    setError("");
    try {
      await api.post(
        `/api/fms/jobcards/${job.job_no}/unhold`,
        needsDate ? { new_delivery_date: newDate } : {},
      );
      onDone?.();
      onClose();
    } catch (err) {
      setError(err.response?.data?.message || "Could not take the job off hold.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <DialogShell title={`Unhold Job #${job.job_no}`} onClose={onClose}>
      {job.active_hold?.reason && (
        <p className="mb-3 rounded bg-amber-50 p-2 text-sm text-amber-800">
          <span className="font-semibold">On hold:</span> {job.active_hold.reason}
        </p>
      )}
      {job.is_deadline_blocked && (
        <p className="mb-3 rounded bg-red-50 p-2 text-sm text-red-800">
          This job is also blocked because its delivery date passed. The new date below clears that too.
        </p>
      )}
      <p className="mb-2 text-sm text-gray-600">
        Work can continue after this. Timers do not restart by themselves — the designer or
        workers press Resume.
      </p>
      {needsDate && (
        <label className="block text-sm">
          <span className="font-semibold text-red-700">
            The delivery date has passed. Set a new delivery date:
          </span>
          <input
            type="datetime-local"
            min={nowLocalInput()}
            value={newDate}
            onChange={(e) => setNewDate(e.target.value)}
            className="mt-1 w-full rounded border p-2 text-sm"
          />
        </label>
      )}
      {error && <div className="mt-2 rounded bg-red-50 p-2 text-sm text-red-700">{error}</div>}
      <div className="mt-4 flex justify-end gap-2">
        <button onClick={onClose} className="rounded px-3 py-1.5 text-sm hover:bg-gray-100">
          Cancel
        </button>
        <button
          onClick={submit}
          disabled={!valid || saving}
          className="rounded bg-green-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-green-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {saving ? "Unholding…" : "▶ Unhold"}
        </button>
      </div>
    </DialogShell>
  );
}




/**
 * "📅 Set new date" for a job blocked because its delivery date passed.
 * Saved as a forced date update (not an edit), and the block is cleared.
 */
export function SetNewDateDialog({ job, onClose, onDone }) {
  const [newDate, setNewDate] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const valid = Boolean(newDate) && new Date(newDate).getTime() > Date.now();
  const missed = job.delivery_date
    ? new Date(job.delivery_date).toLocaleString("en-IN", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : null;

  const submit = async () => {
    if (!valid || saving) return;
    setSaving(true);
    setError("");
    try {
      await api.post(`/api/fms/jobcards/${job.job_no}/set-new-delivery-date`, {
        new_delivery_date: newDate,
      });
      onDone?.();
      onClose();
    } catch (err) {
      setError(err.response?.data?.message || "Could not set the new delivery date.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <DialogShell title={`New delivery date for Job #${job.job_no}`} onClose={onClose}>
      <p className="mb-3 rounded bg-red-50 p-2 text-sm text-red-800">
        <span className="font-semibold">Delivery date passed{missed ? `: ${missed}` : ""}.</span>{" "}
        Nobody can work on this job until you confirm with the client and set a new date.
      </p>
      <p className="mb-2 text-sm text-gray-600">
        This is not counted as a job card edit. Timers do not restart by themselves — the
        designer or workers press Resume.
      </p>
      <label className="block text-sm">
        <span className="font-semibold">New delivery date:</span>
        <input
          type="datetime-local"
          autoFocus
          min={nowLocalInput()}
          value={newDate}
          onChange={(e) => setNewDate(e.target.value)}
          className="mt-1 w-full rounded border p-2 text-sm"
        />
      </label>
      {newDate && !valid && (
        <div className="mt-1 text-xs text-red-600">The new date must be in the future.</div>
      )}
      {error && <div className="mt-2 rounded bg-red-50 p-2 text-sm text-red-700">{error}</div>}
      <div className="mt-4 flex justify-end gap-2">
        <button onClick={onClose} className="rounded px-3 py-1.5 text-sm hover:bg-gray-100">
          Cancel
        </button>
        <button
          onClick={submit}
          disabled={!valid || saving}
          className="rounded bg-red-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {saving ? "Saving…" : "📅 Set new date"}
        </button>
      </div>
    </DialogShell>
  );
}