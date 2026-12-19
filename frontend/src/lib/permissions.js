const SALES_ROLES = new Set(['RESEARCHER', 'COORDINATOR', 'TELECALLER', 'EXECUTIVE', 'CRM']);
const SUPER = new Set(['BOSS', 'ADMIN']);
const isSalesDept = (dept) => typeof dept === 'string' && dept.trim().toLowerCase().startsWith('sales');

export function can(user, perm) {
    if (!user) {
        return false;
    }

    const { role, department: dept } = user;

    // 🔹 Boss/Admin can do everything
    if (SUPER.has(role)) {
        return true;
    }
    // Attendance – everyone logged in
    if (perm === 'attendance.view') {
        return true;
    }
    // EA Dashboard
    if (perm === 'ea.dashboard.view') {
        return (dept === 'EA') || SUPER.has(role);
    }
    // Sales dashboard
    if (perm === 'sales.dashboard.view') {
        return isSalesDept(dept) || dept === "CRM" || SUPER.has(role);
    }

    const SALES_VIEW = [
        'sales.research.view', 'sales.approval.view', 'sales.telecall.view', 'sales.meeting.view', 'sales.crm.view'
    ];

    if (SALES_VIEW.includes(perm)) {
        if(dept === 'CRM') {
            return true;
        }
        if (!isSalesDept(dept)) {
            return false;
        }
        return SALES_ROLES.has(role) || role === 'COORDINATOR'
    }

    // Mutations - Admin / Boss: view-only in UI
    switch (perm) {
        case 'sales.research.mutate': 
            return isSalesDept(dept) && role === 'RESEARCH';

        case 'sales.approval.mutate': 
            return isSalesDept(dept) && role === 'COORDINATOR';

        case 'sales.telecall.mutate': 
            return isSalesDept(dept) && role === 'TELECALLER';

        case 'sales.meeting.mutate': 
            return isSalesDept(dept) && role === 'EXECUTIVE';

        case 'sales.crm.mutate': 
            return ( isSalesDept(dept) && role === 'CRM' ) || dept === 'CRM';
    }         

    // 🔵 JOB FMS VIEW PERMISSIONS
     switch (perm) {
        case 'jobfms.common.view':
            return true; // everyone

        case 'jobfms.writer.view':
            return dept === 'Job Writer' || dept === 'Admin' || dept === "CRM";

        case 'jobfms.coordinator.view':
            return dept === 'Process Coordinator';

        case 'jobfms.designer.view':
            return dept === 'Designer';

        case 'jobfms.crm.view':
            return (isSalesDept(dept) && role === "CRM") || dept === 'CRM';
        
        case 'jobfms.production.view':
            return dept === 'Production Coordinator';

        case 'jobfms.outbound.view':
            return dept === 'Process Coordinator';

        case 'jobfms.quotation.view':
            return dept === 'Accounts' || (isSalesDept(dept) && role === "CRM") || dept === 'CRM' || dept === 'Tender Executive';
        
        case 'jobfms.accounts.view':
            return dept === 'Accounts' || dept === 'CRM';

        case 'jobfms.admin.view':
            // BOSS/ADMIN already short-circuited to true via SUPER.has(role) at the top of this function. Anyone reaching this line is neither — no one else gets the Admin Dashboard.
            return false;

        default:
            return false;

     }


}



// Operational write actions locked to one department — there is NO Boss/Admin
// bypass here (MIS role locks). Must match requireDepartment() on the backend.
// Only CRM writes job cards: create, edit (incl. Direct to Production), cancel.
export function canWriteJobCards(user) {
    return user?.department === "CRM";
}


// Only the Production Coordinator moves production jobs (advance, revert,
// delivered, force-complete, delivery override, add workers). Admin and the
// Boss can still open the Production page, read-only.
export function canActOnProduction(user) {
    return user?.department === "Production Coordinator";
}



// Only the Process Coordinator assigns designers by hand and overrides the
// estimated time. The Boss / Admin can still open the page, read-only.
export function canActAsProcessCoordinator(user) {
    return user?.department === "Process Coordinator";
}



// Only Sir (BOSS role) decides redesign appeals — ADMIN does not.
// Must match requireRole("BOSS") on the backend.
export function isBoss(user) {
    return user?.role === "BOSS";
}

// Only Designer-department users see and appeal their own "designer mistake" redesigns.
export function isDesigner(user) {
    return user?.department === "Designer";
}