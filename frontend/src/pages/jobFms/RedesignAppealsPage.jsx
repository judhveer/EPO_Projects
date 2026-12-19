import { useCallback, useEffect, useState } from "react";
import api from "../../lib/api.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { isBoss } from "../../lib/permissions.js";
import { APPEAL_STATUS_STYLE, fmtDateTime } from "../../components/jobFms/redesign/redesignFormat.js";

const NOTE_MAX = 1000; // must match DECISION_NOTE_MAX on the backend

/**
 * Sir (BOSS role) only: designers' appeals against "designer mistake" redesigns.
 * Pending appeals first (oldest first), then decided ones (newest first).
 * Accept = the designer's minus is removed; Reject = it stays.
 */
export default function RedesignAppealsPage() {
  const { user } = useAuth();
  const [data, setData] = useState({ pending: [], decided: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notes, setNotes] = useState({}); // appealId → note
  const [busyId, setBusyId] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await api.get("/api/fms/redesign-appeals");
      setData({ pending: res.data?.pending || [], decided: res.data?.decided || [] });
      setError("");
    } catch (err) {
      setError(err.response?.data?.message || "Could not load the appeals.");
    } finally {
      setLoading(false);
    }
  }, []);

  const boss = isBoss(user);
  useEffect(() => {
    if (boss) load();
  }, [boss, load]);

  if (!boss) return <div className="p-6">Not Authorized</div>;

  const decide = async (appeal, decision) => {
    const verb = decision === "accepted" ? "ACCEPT (remove the minus)" : "REJECT (keep the minus)";
    if (!window.confirm(`${verb} the appeal of ${appeal.designer?.username} on Job #${appeal.job_no}?`)) return;
    setBusyId(appeal.id);
    setError("");
    try {
      await api.patch(`/api/fms/redesign-appeals/${appeal.id}/decide`, {
        decision,
        note: (notes[appeal.id] || "").trim(),
      });
      await load();
    } catch (err) {
      setError(err.response?.data?.message || "Could not save the decision.");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6">
      <h2 className="text-xl font-bold">Redesign Appeals</h2>
      {error && <div className="rounded bg-red-50 p-2 text-sm text-red-700">{error}</div>}
      {loading ? (
        <div className="py-6 text-center text-gray-500">Loading appeals…</div>
      ) : (
        <>
          <section>
            <h3 className="mb-2 font-semibold">Pending ({data.pending.length})</h3>
            {data.pending.length === 0 ? (
              <div className="rounded border border-dashed p-4 text-center text-sm text-gray-500">No pending appeals.</div>
            ) : (
              <div className="space-y-3">
                {data.pending.map((a) => (
                  <div key={a.id} className="rounded-lg border border-amber-200 bg-amber-50/40 p-3 text-sm">
                    <AppealDetails appeal={a} />
                    <textarea
                      rows={2}
                      maxLength={NOTE_MAX}
                      value={notes[a.id] || ""}
                      onChange={(e) => setNotes((prev) => ({ ...prev, [a.id]: e.target.value }))}
                      placeholder="Note for the designer and CRM (optional)"
                      className="mt-2 w-full rounded border p-2 text-sm"
                    />
                    <div className="mt-2 flex justify-end gap-2">
                      <button
                        disabled={busyId === a.id}
                        onClick={() => decide(a, "rejected")}
                        className="rounded bg-red-600 px-3 py-1.5 font-semibold text-white hover:bg-red-700 disabled:opacity-50"
                      >
                        ❌ Reject (minus stays)
                      </button>
                      <button
                        disabled={busyId === a.id}
                        onClick={() => decide(a, "accepted")}
                        className="rounded bg-green-600 px-3 py-1.5 font-semibold text-white hover:bg-green-700 disabled:opacity-50"
                      >
                        ✅ Accept (remove minus)
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section>
            <h3 className="mb-2 font-semibold">Decided ({data.decided.length})</h3>
            {data.decided.length === 0 ? (
              <div className="rounded border border-dashed p-4 text-center text-sm text-gray-500">Nothing decided yet.</div>
            ) : (
              <div className="space-y-3">
                {data.decided.map((a) => {
                  const style = APPEAL_STATUS_STYLE[a.status];
                  return (
                    <div key={a.id} className="rounded-lg border p-3 text-sm">
                      <AppealDetails appeal={a} />
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <span className={`rounded px-1.5 py-0.5 text-xs font-semibold ${style?.className || ""}`}>
                          {style?.label || a.status}
                        </span>
                        <span className="text-xs text-gray-500">
                          by {a.decidedBy?.username || "—"} on {fmtDateTime(a.decided_at)}
                        </span>
                      </div>
                      {a.decision_note && <div className="mt-1 italic text-gray-600">Note: {a.decision_note}</div>}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function AppealDetails({ appeal }) {
  const round = appeal.clientApproval;
  return (
    <div className="space-y-1">
      <div className="font-semibold">
        Job #{appeal.job_no} · {appeal.jobCard?.client_name || "—"}
        <span className="ml-2 font-normal text-gray-500">Approval round {round?.instance ?? "—"}</span>
      </div>
      <div className="text-xs text-gray-600">
        Designer: <b>{appeal.designer?.username || "—"}</b> · Marked as designer mistake by{" "}
        <b>{round?.redesignMarkedBy?.username || "—"}</b> on {fmtDateTime(round?.redesign_marked_at)} · Appealed on{" "}
        {fmtDateTime(appeal.appealed_at)}
      </div>
      <div className="rounded bg-white/70 p-2">
        <span className="font-semibold">Client feedback:</span> {round?.client_feedback || "—"}
      </div>
      <div className="rounded bg-white/70 p-2">
        <span className="font-semibold">Designer's appeal:</span> {appeal.appeal_text}
      </div>
    </div>
  );
}