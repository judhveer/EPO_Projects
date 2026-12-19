import { useCallback, useEffect, useState } from "react";
import api from "../../../lib/api.js";
import { APPEAL_TEXT_MIN, APPEAL_TEXT_MAX, APPEAL_STATUS_STYLE, fmtDateTime } from "./redesignFormat.js";

/**
 * Designer dashboard: every redesign the CRM marked as this designer's mistake,
 * with "Appeal to Sir" (once per round, within 7 days) and the appeal's status.
 * Shows nothing when the designer has no such redesign.
 */
export default function RedesignMistakesPanel() {
  const [rounds, setRounds] = useState([]);
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);
  const [appealing, setAppealing] = useState(null); // round being appealed

  const load = useCallback(async () => {
    try {
      const res = await api.get("/api/fms/redesign-appeals/mine");
      setRounds(res.data?.rounds || []);
      setError("");
    } catch (err) {
      setError(err.response?.data?.message || "Could not load your redesign mistakes.");
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (!error && rounds.length === 0) return null;

  const canAppealCount = rounds.filter((r) => r.can_appeal).length;

  return (
    <div className="mb-4 rounded-lg border border-red-200 bg-red-50/40">
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between px-4 py-2 text-left text-sm font-semibold text-red-800"
      >
        <span>
          ⚠️ Redesigns marked as my mistake ({rounds.length})
          {canAppealCount > 0 && (
            <span className="ml-2 rounded bg-red-600 px-1.5 py-0.5 text-[11px] text-white">
              {canAppealCount} can be appealed
            </span>
          )}
        </span>
        <span>{open ? "▲" : "▼"}</span>
      </button>

      {error && <div className="px-4 pb-2 text-sm text-red-700">{error}</div>}

      {open && rounds.length > 0 && (
        <div className="overflow-x-auto px-2 pb-3">
          <table className="w-full text-xs">
            <thead>
              <tr className="bg-red-100 text-left text-red-900">
                <th className="p-2">Job</th>
                <th className="p-2">Marked by</th>
                <th className="p-2">Marked at</th>
                <th className="p-2">Client feedback</th>
                <th className="p-2">Appeal</th>
              </tr>
            </thead>
            <tbody>
              {rounds.map((r) => {
                const style = r.appeal ? APPEAL_STATUS_STYLE[r.appeal.status] : null;
                return (
                  <tr key={r.id} className="border-t border-red-100 align-top">
                    <td className="p-2 font-semibold">
                      #{r.job_no}
                      <div className="font-normal text-gray-500">{r.jobCard?.client_name}</div>
                    </td>
                    <td className="p-2">{r.redesignMarkedBy?.username || "—"}</td>
                    <td className="p-2 whitespace-nowrap">{fmtDateTime(r.redesign_marked_at)}</td>
                    <td className="p-2 max-w-[260px] break-words">{r.client_feedback || "—"}</td>
                    <td className="p-2">
                      {style ? (
                        <div className="space-y-1">
                          <span className={`inline-block rounded px-1.5 py-0.5 font-semibold ${style.className}`}>
                            {style.label}
                          </span>
                          {r.appeal.decision_note && (
                            <div className="italic text-gray-600">Sir: {r.appeal.decision_note}</div>
                          )}
                        </div>
                      ) : r.can_appeal ? (
                        <div className="space-y-1">
                          <button
                            onClick={() => setAppealing(r)}
                            className="rounded bg-red-600 px-2 py-1 font-semibold text-white hover:bg-red-700"
                          >
                            Appeal to Sir
                          </button>
                          <div className="text-gray-500">by {fmtDateTime(r.appeal_deadline)}</div>
                        </div>
                      ) : (
                        <span className="text-gray-500">Appeal window closed</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {appealing && (
        <AppealDialog
          round={appealing}
          onClose={() => setAppealing(null)}
          onDone={() => {
            setAppealing(null);
            load();
          }}
        />
      )}
    </div>
  );
}

function AppealDialog({ round, onClose, onDone }) {
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const length = text.trim().length;
  const valid = length >= APPEAL_TEXT_MIN && length <= APPEAL_TEXT_MAX;

  const submit = async () => {
    if (!valid || saving) return;
    setSaving(true);
    setError("");
    try {
      await api.post("/api/fms/redesign-appeals", {
        client_approval_id: round.id,
        appeal_text: text.trim(),
      });
      onDone();
    } catch (err) {
      setError(err.response?.data?.message || "Could not send the appeal.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className="w-full max-w-md rounded-xl bg-white p-5 text-gray-800 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <h3 className="mb-3 text-lg font-bold">Appeal to Sir — Job #{round.job_no}</h3>
        <p className="mb-3 rounded bg-gray-50 p-2 text-sm">
          <span className="font-semibold">Client feedback:</span> {round.client_feedback || "—"}
        </p>
        <p className="mb-2 text-sm text-gray-600">
          {round.redesignMarkedBy?.username || "The CRM"} marked this redesign as your mistake. Explain why it
          was not. You can appeal only once; Sir decides.
        </p>
        <textarea
          autoFocus
          rows={4}
          maxLength={APPEAL_TEXT_MAX}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Why was this not a designer mistake?"
          className="w-full rounded border p-2 text-sm"
        />
        <div className={`text-xs ${length >= APPEAL_TEXT_MIN ? "text-gray-500" : "text-red-600"}`}>
          {length} / {APPEAL_TEXT_MAX} (minimum {APPEAL_TEXT_MIN})
        </div>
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
            {saving ? "Sending…" : "Send appeal"}
          </button>
        </div>
      </div>
    </div>
  );
}