require("dotenv").config();
const express = require("express");
const path = require("path");
const { Pool } = require("pg");

const app = express();
const PORT = process.env.PORT || 3000;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl:
    process.env.DATABASE_URL && !process.env.DATABASE_URL.includes("localhost")
      ? { rejectUnauthorized: false }
      : false,
});

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const DEFAULT_ROLES = [
  {
    role_key: "manager",
    display_name: "Manager (Full Access)",
    can_dashboard: true,
    can_main_jo: true,
    can_backup_jo: true,
    can_edit: true,
    can_delete: true,
    can_export: true,
  },
  {
    role_key: "encoder",
    display_name: "JO Encoder (Main & Backup Forms)",
    can_dashboard: false,
    can_main_jo: true,
    can_backup_jo: true,
    can_edit: false,
    can_delete: false,
    can_export: false,
  },
  {
    role_key: "approver",
    display_name: "Ops Approver (Robina / Eric / Pau / Lorran / Mark / Ren / Cossaine)",
    can_dashboard: true,
    can_main_jo: false,
    can_backup_jo: false,
    can_edit: true,
    can_delete: false,
    can_export: true,
  },
  {
    role_key: "viewer",
    display_name: "Viewer (Read-Only Dashboard)",
    can_dashboard: true,
    can_main_jo: false,
    can_backup_jo: false,
    can_edit: false,
    can_delete: false,
    can_export: true,
  },
];

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS job_orders (
      id SERIAL PRIMARY KEY,
      delivery_date DATE NOT NULL DEFAULT CURRENT_DATE,
      jo_number TEXT NOT NULL,
      form_type TEXT NOT NULL DEFAULT 'MAIN',
      grocery_name TEXT NOT NULL,
      number_of_drops INTEGER NOT NULL DEFAULT 1,
      rider_name TEXT NOT NULL,
      secondary_rider_name TEXT,
      ops_approval_status TEXT NOT NULL DEFAULT 'Pending',
      audit_approval TEXT,
      ops_approver TEXT,
      remarks TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS role_permissions (
      role_key TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      can_dashboard BOOLEAN NOT NULL DEFAULT TRUE,
      can_main_jo BOOLEAN NOT NULL DEFAULT TRUE,
      can_backup_jo BOOLEAN NOT NULL DEFAULT TRUE,
      can_edit BOOLEAN NOT NULL DEFAULT TRUE,
      can_delete BOOLEAN NOT NULL DEFAULT FALSE,
      can_export BOOLEAN NOT NULL DEFAULT TRUE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  for (const r of DEFAULT_ROLES) {
    await pool.query(
      `INSERT INTO role_permissions (
        role_key, display_name, can_dashboard, can_main_jo, can_backup_jo, can_edit, can_delete, can_export
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (role_key) DO NOTHING`,
      [
        r.role_key,
        r.display_name,
        r.can_dashboard,
        r.can_main_jo,
        r.can_backup_jo,
        r.can_edit,
        r.can_delete,
        r.can_export,
      ]
    );
  }
}

function buildDateFilter(range, customDate) {
  if (range === "today") {
    return { clause: "WHERE delivery_date = CURRENT_DATE", params: [] };
  }
  if (range === "week") {
    return {
      clause: "WHERE delivery_date >= CURRENT_DATE - INTERVAL '7 days'",
      params: [],
    };
  }
  if (range === "custom" && customDate) {
    return { clause: "WHERE delivery_date = $1::date", params: [customDate] };
  }
  return { clause: "", params: [] };
}

app.get("/api/permissions", async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM role_permissions
       ORDER BY CASE role_key
         WHEN 'manager' THEN 1
         WHEN 'encoder' THEN 2
         WHEN 'approver' THEN 3
         WHEN 'viewer' THEN 4
         ELSE 5
       END`
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/permissions/:roleKey", async (req, res) => {
  try {
    const roleKey = String(req.params.roleKey || "").trim().toLowerCase();
    if (!roleKey) {
      return res.status(400).json({ error: "Invalid role key." });
    }
    const {
      display_name,
      can_dashboard,
      can_main_jo,
      can_backup_jo,
      can_edit,
      can_delete,
      can_export,
    } = req.body;

    const { rows } = await pool.query(
      `UPDATE role_permissions
       SET display_name = COALESCE($1, display_name),
           can_dashboard = COALESCE($2, can_dashboard),
           can_main_jo = COALESCE($3, can_main_jo),
           can_backup_jo = COALESCE($4, can_backup_jo),
           can_edit = COALESCE($5, can_edit),
           can_delete = COALESCE($6, can_delete),
           can_export = COALESCE($7, can_export),
           updated_at = NOW()
       WHERE role_key = $8
       RETURNING *`,
      [
        display_name ?? null,
        typeof can_dashboard === "boolean" ? can_dashboard : null,
        typeof can_main_jo === "boolean" ? can_main_jo : null,
        typeof can_backup_jo === "boolean" ? can_backup_jo : null,
        typeof can_edit === "boolean" ? can_edit : null,
        typeof can_delete === "boolean" ? can_delete : null,
        typeof can_export === "boolean" ? can_export : null,
        roleKey,
      ]
    );

    if (!rows.length) {
      return res.status(404).json({ error: "Role not found." });
    }
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/job-orders", async (req, res) => {
  try {
    const {
      delivery_date,
      form_type,
      jo_number,
      grocery_name,
      number_of_drops,
      rider_name,
      primary_rider_name,
      secondary_rider_name,
      ops_approval,
      ops_approval_status,
      audit_verification,
      audit_approval,
      approver_name,
      remarks,
    } = req.body;

    const normalizedType = form_type === "BACKUP" ? "BACKUP" : "MAIN";
    const joId = String(jo_number || "").trim().toUpperCase();
    const grocery = String(grocery_name || "").trim();
    const drops = Number(number_of_drops);
    const primaryRider = String(primary_rider_name || rider_name || "").trim();
    const secondaryRider =
      normalizedType === "BACKUP"
        ? String(secondary_rider_name || "").trim() || null
        : null;
    const opsStatus = ops_approval || ops_approval_status || "Pending";
    const auditVal =
      normalizedType === "MAIN"
        ? audit_verification || audit_approval || "Pending"
        : audit_approval || null;

    if (!joId || !grocery || !primaryRider || !Number.isFinite(drops) || drops < 1) {
      return res
        .status(400)
        .json({ error: "Please fill in all required Job Order fields." });
    }

    const allowedOps = ["Pending", "Approved", "Not Approved", "Reject"];
    if (!allowedOps.includes(opsStatus)) {
      return res.status(400).json({ error: `Invalid Ops Approval: ${opsStatus}` });
    }

    const { rows } = await pool.query(
      `INSERT INTO job_orders (
        delivery_date,
        jo_number,
        form_type,
        grocery_name,
        number_of_drops,
        rider_name,
        secondary_rider_name,
        ops_approval_status,
        audit_approval,
        ops_approver,
        remarks
      ) VALUES (COALESCE($1::date, CURRENT_DATE), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      RETURNING *`,
      [
        delivery_date || null,
        joId,
        normalizedType,
        grocery,
        Math.round(drops),
        primaryRider,
        secondaryRider,
        opsStatus,
        auditVal,
        approver_name || null,
        remarks ? String(remarks).trim() : null,
      ]
    );

    res.status(201).json(rows[0]);
  } catch (err) {
    console.error("POST /api/job-orders error:", err);
    res.status(500).json({ error: err.message });
  }
});

app.patch("/api/job-orders/:id", async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: "Invalid record ID." });
    }

    const existingRes = await pool.query("SELECT * FROM job_orders WHERE id = $1", [id]);
    if (!existingRes.rows.length) {
      return res.status(404).json({ error: "Record not found." });
    }
    const current = existingRes.rows[0];

    const nextDate =
      req.body.delivery_date !== undefined
        ? req.body.delivery_date || new Date().toISOString().slice(0, 10)
        : String(current.delivery_date || "").slice(0, 10) ||
          new Date().toISOString().slice(0, 10);
    const nextJo =
      req.body.jo_number !== undefined
        ? String(req.body.jo_number).trim().toUpperCase()
        : current.jo_number;
    const nextType =
      req.body.form_type !== undefined
        ? req.body.form_type === "BACKUP"
          ? "BACKUP"
          : "MAIN"
        : current.form_type;
    const nextGrocery =
      req.body.grocery_name !== undefined
        ? String(req.body.grocery_name).trim()
        : current.grocery_name;
    const nextDrops =
      req.body.number_of_drops !== undefined
        ? Math.max(1, Math.round(Number(req.body.number_of_drops)))
        : current.number_of_drops;
    const nextRider =
      req.body.rider_name !== undefined
        ? String(req.body.rider_name).trim()
        : current.rider_name;
    const nextSecondaryRider =
      req.body.secondary_rider_name !== undefined
        ? nextType === "BACKUP"
          ? String(req.body.secondary_rider_name || "").trim() || null
          : null
        : current.secondary_rider_name;

    const rawOps = req.body.ops_approval_status ?? req.body.ops_approval;
    const nextOps =
      rawOps !== undefined ? String(rawOps).trim() : current.ops_approval_status;
    const allowedOps = ["Pending", "Approved", "Not Approved", "Reject"];
    if (!allowedOps.includes(nextOps)) {
      return res.status(400).json({ error: `Invalid Ops Approval: ${nextOps}` });
    }

    const rawAudit = req.body.audit_approval ?? req.body.audit_verification;
    const nextAudit =
      rawAudit !== undefined
        ? rawAudit
          ? String(rawAudit).trim()
          : null
        : current.audit_approval;

    const rawApprover = req.body.approver_name ?? req.body.ops_approver;
    const nextApprover =
      rawApprover !== undefined
        ? rawApprover
          ? String(rawApprover).trim()
          : null
        : current.ops_approver;

    const nextRemarks =
      req.body.remarks !== undefined
        ? req.body.remarks
          ? String(req.body.remarks).trim()
          : null
        : current.remarks;

    const { rows } = await pool.query(
      `UPDATE job_orders
       SET delivery_date = COALESCE($1::date, delivery_date),
           jo_number = $2,
           form_type = $3,
           grocery_name = $4,
           number_of_drops = $5,
           rider_name = $6,
           secondary_rider_name = $7,
           ops_approval_status = $8,
           audit_approval = $9,
           ops_approver = $10,
           remarks = $11
       WHERE id = $12
       RETURNING *`,
      [
        nextDate,
        nextJo,
        nextType,
        nextGrocery,
        nextDrops,
        nextRider,
        nextSecondaryRider,
        nextOps,
        nextAudit,
        nextApprover,
        nextRemarks,
        id,
      ]
    );

    res.json(rows[0]);
  } catch (err) {
    console.error("PATCH /api/job-orders/:id error:", err);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/job-orders/:id", async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: "Invalid record ID." });
    }
    const { rowCount } = await pool.query(
      "DELETE FROM job_orders WHERE id = $1",
      [id]
    );
    if (!rowCount) {
      return res.status(404).json({ error: "Record not found." });
    }
    res.json({ deleted: true, id });
  } catch (err) {
    console.error("DELETE /api/job-orders/:id error:", err);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/dashboard", async (req, res) => {
  try {
    const { range = "all", date = "" } = req.query;
    const { clause, params } = buildDateFilter(range, date);

    const recordsQuery = await pool.query(
      `SELECT * FROM job_orders ${clause} ORDER BY delivery_date DESC, id DESC`,
      params
    );
    const records = recordsQuery.rows;

    const totalJobOrders = records.length;
    const totalDrops = records.reduce(
      (sum, r) => sum + Number(r.number_of_drops || 0),
      0
    );
    const opsApproved = records.filter(
      (r) => r.ops_approval_status === "Approved"
    ).length;
    const pendingOrReject = records.filter((r) =>
      ["Pending", "Reject", "Not Approved"].includes(r.ops_approval_status)
    ).length;

    const aggMap = new Map();
    records.forEach((r) => {
      const key = `${r.rider_name}|||${r.grocery_name}`;
      aggMap.set(key, {
        rider_name: r.rider_name,
        grocery_name: r.grocery_name,
        total_drops:
          (aggMap.get(key)?.total_drops || 0) + Number(r.number_of_drops || 0),
      });
    });

    res.json({
      kpis: {
        total_job_orders: totalJobOrders,
        total_drops: totalDrops,
        ops_approved: opsApproved,
        pending_or_reject: pendingOrReject,
      },
      dropsPerRiderPerGrocery: Array.from(aggMap.values()).sort(
        (a, b) => b.total_drops - a.total_drops
      ),
      records,
    });
  } catch (err) {
    console.error("GET /api/dashboard error:", err);
    res.status(500).json({ error: err.message });
  }
});

app.get("*", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Server running on http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error("Failed to initialize database:", err);
    process.exit(1);
  });
