import React from "react";
import DesignerTable from "../../components/jobFms/DesignerTable";
import RedesignMistakesPanel from "../../components/jobFms/redesign/RedesignMistakesPanel.jsx";
import { useAuth } from "../../context/AuthContext";
import { isDesigner } from "../../lib/permissions";

export default function DesignerDashboard() {
  const { user } = useAuth();
  return <div>
    {/* Redesigns the CRM marked as this designer's mistake, with "Appeal to Sir" */}
    {isDesigner(user) && <RedesignMistakesPanel />}
    < DesignerTable />
  </div>;
}