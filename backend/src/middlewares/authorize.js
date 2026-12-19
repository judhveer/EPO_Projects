import { can } from '../policies/access.js';

export function requireBossOrAdmin(req, res, next) {
    const role = req.user?.role;
    if (role === 'BOSS' || role === 'ADMIN') {
        return next();
    }

    return res.status(403).json({
        message: "Admins/Boss only",
        status: false,
        data: null
    });
}

export function requirePermission(perm){
    return (req, res, next) => {
        if(can(req.user, perm)){
            console.log(`Permission granted: ${perm} for user ${req.user?.username}`);
            return next();
        }
        console.log(`Permission denied: ${perm} for user ${req.user?.username} with department ${req.user?.department} and role ${req.user?.role}`);
        return res.status(403).json({
            message: `You don't have permission to access this resource. Forbidden: ${perm}`,
            status: false,
            data: null
        });
    }
}



// Allows only users of the given departments — there is NO Boss/Admin bypass.
// Used for operational actions that only one department may do (MIS role locks:
// e.g. only CRM writes job cards). Viewing stays open; only actions use this.
export function requireDepartment(...departments) {
    const allowed = new Set(departments);
    return (req, res, next) => {
        if (req.user?.isActive && allowed.has(req.user.department)) {
            return next();
        }
        return res.status(403).json({
            message: `Only ${departments.join(" / ")} users can do this.`,
            status: false,
            data: null
        });
    };
}




// Allows only active users with one of the given roles (e.g. "BOSS").
// Used where the approved rules name one person ("only sir decides appeals").
export function requireRole(...roles) {
    const allowed = new Set(roles);
    return (req, res, next) => {
        if (req.user?.isActive && allowed.has(req.user.role)) {
            return next();
        }
        return res.status(403).json({
            message: `Only ${roles.join(" / ")} can do this.`,
            status: false,
            data: null
        });
    };
}