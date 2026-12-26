
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import morgan from 'morgan';
import dotenv from 'dotenv';
import models from './models/index.js';
import fs from 'fs';
import path from 'path';
// import { Op } from "sequelize";
// import axios from 'axios';
// const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;


// --- NEW: Auth middleware & routes ---
import authenticate from './middlewares/authenticate.js';
import { requirePermission } from './middlewares/authorize.js';
import authRoutes from './routes/auth.js';



// salespipeline routes
import researchRoutes from './routes/salesPipeline/researchRoutes.js';
import approvalRoutes from './routes/salesPipeline/approvalRoutes.js';
import telecallRoutes from './routes/salesPipeline/telecallRoutes.js';
import meetingRoutes from './routes/salesPipeline/meetingRoutes.js';
import crmRoutes from './routes/salesPipeline/crmRoutes.js';
import leadRoutes from './routes/salesPipeline/leadRoutes.js';
import coordinatorRoutes from './routes/salesPipeline/coordinatorRoutes.js';



// Attendance routes // Attendance imports
import attendanceRoutes from './routes/attendance/attendance.js';
import leaveRoutes from './routes/attendance/leave.js';
import holidayRoutes from './routes/attendance/holiday.js';
import leaveConfigRoutes from './routes/attendance/leaveConfig.js';
import auditLogRoutes from './routes/attendance/auditLog.js';
// import attendanceBot from "./utils/attendance/bot.js";



// taskbot imports
import taskRoutes from './routes/taskBot/taskRoutes.js';
import taskBot from './controllers/taskbotController/bot.js';


// JOB IMPORTS:
import { startLeaveAllocationJob } from './jobs/attendance/scheduleLeaveAllocationJob.js';
import { startAttendanceResolutionJob } from './jobs/attendance/scheduleAttendanceResolutionJob.js';
import { startAttendanceReminderJob } from "./jobs/attendance/scheduleAttendanceReminderJob.js"
import { startCheckoutReminderJob } from './jobs/attendance/scheduleCheckoutReminderJob.js';
import { startDesignerSweepJob } from "./jobs/jobFMS/scheduleDesignerSweepJob.js";
import { startTimerSweepJob } from "./jobs/jobFMS/scheduleTimerSweepJob.js";
import { startDeadlineBlockJob } from "./jobs/jobFMS/scheduleDeadlineBlockJob.js";
import { startStageBudgetJob } from "./jobs/mis/scheduleStageBudgetJob.js";
import { startScoreEventJob } from "./jobs/mis/scheduleScoreEventJob.js";



//Taskbot jobs
 import { startTaskReportJob } from "./jobs/taskbot/scheduleReports.js";


// disc routes
import discRoutes from "./routes/discResult/discRoutes.js"


// jobFms Routes
import jobCardRoutes from "./routes/jobFmsRoutes/jobCard.routes.js";
import clientRoutes from "./routes/jobFmsRoutes/clientDetails.routes.js"
import userRoutes from "./routes/jobFmsRoutes/users.routes.js";


import itemMasterRoutes from "./routes/jobFmsRoutes/itemMaster.routes.js";
import processCoordinatorRoutes from "./routes/jobFmsRoutes/processCoordinator.routes.js";
import designerRoutes from "./routes/jobFmsRoutes/designer.routes.js";
import crmJobsRoutes from "./routes/jobFmsRoutes/crmJobs.routes.js";
import redesignAppealRoutes from "./routes/jobFmsRoutes/redesignAppeal.routes.js";
import commonDashboardRoutes from "./routes/jobFmsRoutes/commonDashboard.routes.js"
import productionDashboardRoutes from "./routes/jobFmsRoutes/production.routes.js";
import outboundRoutes from "./routes/jobFmsRoutes/outbound.routes.js";
import quotationRoutes from "./routes/jobFmsRoutes/quotation.routes.js";


import stageWorkerRoutes from "./routes/jobFmsRoutes/stageWorker.routes.js";
import deliveryWorkerRoutes from "./routes/jobFmsRoutes/deliveryWorker.routes.js";  
import deliveryPublicRoutes from "./routes/jobFmsRoutes/deliveryPublic.routes.js";
// Push notification subscription management
import pushNotificationRoutes from "./routes/pushNotification.routes.js";
// For Accounts dashboard
import accountsRoutes from "./routes/jobFmsRoutes/accounts.routes.js";
// For Admin Panel
import adminRoutes from "./adminPanel/routes/index.routes.js";




import notFound from './middlewares/salesPipeline/notFound.js';
import errorHandler from './middlewares/salesPipeline/error.js';


// direct controller import for pause-on-logout (see discussion in AuthContext.jsx)
import { pauseOnLogout } from "./controllers/jobFmsController/designer.controller.js";
import { pauseWorkerOnLogout } from "./controllers/jobFmsController/stageWorker.controller.js"; 
import { closeBrowser } from "./controllers/jobFmsController/quotation.controller.js";

// import redis configuration
import { connectRedis } from "./config/redis.js";


dotenv.config();




const app = express();
app.set('trust proxy', 1);      // ←  trust Nginx's X-Forwarded-For header
app.use(helmet());


app.use(cors({
  // https://management.easternpanoramaoffset.com
  // http://localhost:5173
  origin: "https://management.easternpanoramaoffset.com", // change to frontend URL in production
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(morgan('dev'));
// app.use(express.static('dist'));


// ---------- NEW: helper to gate per method ----------
// GET/HEAD/OPTIONS => permView, others => permMutate (fallback to permView if mutate not provided)
// ---------- Gate by HTTP method ----------
const gateByMethod = (permView, permMutate = null) => [
  authenticate,
  (req, res, next) => {
    const isRead = ['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    const perm = isRead ? permView : (permMutate || permView);
    return requirePermission(perm)(req, res, next);
  }
];


app.get('/health', (req, res) => res.json({ ok: true }));


// Public delivery route — BEFORE auth middleware, outside protected routes
app.use("/api/public/delivery", deliveryPublicRoutes);

app.use('/api/auth', authRoutes);        // POST /api/auth/login, POST /api/auth/users, GET /api/auth/me
app.use("/api/disc", discRoutes);


// salespipeline route define
app.use('/api/sales/research',
  ...gateByMethod('sales.research.view', 'sales.research.mutate'),
  researchRoutes
);
app.use('/api/sales/approval',
  ...gateByMethod('sales.approval.view', 'sales.approval.mutate'),
  approvalRoutes
);
app.use('/api/sales/telecall',
  ...gateByMethod('sales.telecall.view', 'sales.telecall.mutate'),
  telecallRoutes
);
app.use('/api/sales/meeting',
  ...gateByMethod('sales.meeting.view', 'sales.meeting.mutate'),
  meetingRoutes
);
app.use('/api/sales/crm',
  ...gateByMethod('sales.crm.view', 'sales.crm.mutate'),
  crmRoutes
);
app.use('/api/sales/leads',
  authenticate,
  requirePermission('sales.dashboard.view'),
  leadRoutes
);

app.use('/api/sales/coordinator', authenticate, coordinatorRoutes);


// Attendance route define
app.use('/api/attendance',
  authenticate,
  // requirePermission('attendance.view'),
  attendanceRoutes
);

app.use('/api/leave', authenticate, leaveRoutes); 

app.use('/api/holidays', authenticate, holidayRoutes);

app.use('/api/leave-config', authenticate, leaveConfigRoutes);

app.use('/api/audit-log', authenticate, auditLogRoutes);




// taskbot route define
// Mount the route
app.use('/api/tasks',
  authenticate,
  requirePermission('ea.dashboard.view'), taskRoutes);



// Job FMS Routes
app.use("/api/fms/jobcards",
  authenticate,
  jobCardRoutes
);

app.use("/api/clients", 
  authenticate,
  clientRoutes);

app.use("/api/users", 
  authenticate,
  userRoutes);

app.use("/api/fms/items", 
  authenticate,
  itemMasterRoutes
);


app.use("/api/fms/process-coordinator",
  authenticate,
  // requirePermission('fms.process_coordinator.view'),
  processCoordinatorRoutes
);

// ── Unprotected — no auth middleware ─────────────────────────────────────────
// sendBeacon cannot send Authorization headers, so this route must be
// outside the auth middleware. Token is verified manually inside the controller.
app.post("/api/fms/designers/pause-on-logout", pauseOnLogout);
app.post("/api/fms/worker/pause-on-logout", pauseWorkerOnLogout); 


app.use("/api/fms/designers",
  authenticate,
  // requirePermission('fms.designers.view'),
  designerRoutes
);

app.use("/api/fms/crm",
  authenticate,
  // requirePermission('fms.crm.view'),
  crmJobsRoutes
);

// Redesign "designer mistake" appeals (designer files, Boss decides)
app.use("/api/fms/redesign-appeals",
  authenticate,
  redesignAppealRoutes
);

app.use("/api/fms/common-dashboard", 
  authenticate,
  commonDashboardRoutes);

app.use("/api/fms/production", 
  authenticate,
  productionDashboardRoutes);


app.use("/api/fms/outbound", 
  authenticate,
  outboundRoutes);


app.use("/api/fms/quotations", authenticate, quotationRoutes);

// Authenticated worker master route — inside auth-protected routes
app.use("/api/fms/worker", authenticate, stageWorkerRoutes);
app.use("/api/fms/delivery-worker", authenticate, deliveryWorkerRoutes);

// Push notification subscription management
app.use("/api/notifications", pushNotificationRoutes);

// For Accounts dashboard
app.use("/api/fms/accounts", accountsRoutes);

// For Admin Panel
app.use("/api/admin", authenticate, adminRoutes);


// error handling middlewares
app.use(notFound);
app.use(errorHandler);



// --- Bot & Scheduler Flags ---
let attendanceBotRunning = false;
let taskBotRunning = false;



export async function init() {
  try {
    // assertEnv();
    await models.sequelize.authenticate();

    // Connect Redis — non-fatal if unavailable, app runs without cache
    await connectRedis();

    await models.sequelize.sync({ alter: false }); // dev only
    console.log("DB sync successful");

    // await attendanceBot.telegram.deleteWebhook();
    // await taskBot.telegram.deleteWebhook();

    // await attendanceBot.launch({ dropPendingUpdates: true });
    // console.log("Attendance bot is running");
    // attendanceBotRunning = true;

    // taskBot.launch();
    // console.log("Task bot is running");
    // taskBotRunning = true;

    startTaskReportJob();
    startLeaveAllocationJob();
    startAttendanceResolutionJob(); 
    startAttendanceReminderJob();
    startCheckoutReminderJob();
    startDesignerSweepJob();
    startTimerSweepJob();
    startDeadlineBlockJob();
    startStageBudgetJob();
    startScoreEventJob();
  }
  catch (err) {
    console.error("Failed to initialize application:", err);
    process.exit(1);
  }

  return app;
}



// Stop safely
process.once('SIGINT', () => {
  // if (attendanceBotRunning) attendanceBot.stop('SIGINT');
  if (taskBotRunning) taskBot.stop('SIGINT');
});

process.once('SIGTERM', () => {
  // if (attendanceBotRunning) attendanceBot.stop('SIGTERM');
  if (taskBotRunning) taskBot.stop('SIGTERM');
});



process.on("SIGTERM", closeBrowser);
process.on("SIGINT",  closeBrowser);

export default app;