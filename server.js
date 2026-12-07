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

let schemaCols = new Set();

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS riders (
      id SERIAL PRIMARY KEY,
      full_name TEXT NOT NULL UNIQUE,
      rider_type TEXT NOT NULL DEFAULT 'MAIN',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS job_orders (
      id SERIAL PRIMARY KEY,
      delivery_date DATE NOT NULL DEFAULT CURRENT_DATE,
      jo_number TEXT NOT NULL,
      form_type TEXT NOT NULL DEFAULT 'MAIN',
      grocery_name TEXT NOT NULL,
      number_of_drops INTEGER NOT NULL DEFAULT 1,
      rider_name TEXT NOT NULL DEFAULT '',
      secondary_rider_name TEXT,
      ops_approval_status TEXT NOT NULL DEFAULT 'Pending',
      audit_approval TEXT,
      ops_approver TEXT,
      remarks TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  // Bring an older/existing job_orders table up to date without losing data
  await pool.query(`
    ALTER TABLE job_orders ADD COLUMN IF NOT EXISTS delivery_date DATE NOT NULL DEFAULT CURRENT_DATE;
    ALTER TABLE job_orders ADD COLUMN IF NOT EXISTS form_type TEXT NOT NULL DEFAULT 'MAIN';
    ALTER TABLE job_orders ADD COLUMN IF NOT EXISTS number_of_drops INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE job_orders ADD COLUMN IF NOT EXISTS rider_name TEXT NOT NULL DEFAULT '';
    ALTER TABLE job_orders ADD COLUMN IF NOT EXISTS secondary_rider_name TEXT;
    ALTER TABLE job_orders ADD COLUMN IF NOT EXISTS ops_approval_status TEXT NOT NULL DEFAULT 'Pending';
    ALTER TABLE job_orders ADD COLUMN IF NOT EXISTS audit_approval TEXT;
    ALTER TABLE job_orders ADD COLUMN IF NOT EXISTS ops_approver TEXT;
    ALTER TABLE job_orders ADD COLUMN IF NOT EXISTS remarks TEXT;
  `);

  const colRes = await pool.query(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'job_orders'
  `);
  schemaCols = new Set(colRes.rows.map((r) => r.column_name));

  // If an older table had primary_rider_name and rider_name was empty, backfill it
  if (schemaCols.has("primary_rider_name") && schemaCols.has("rider_name")) {
    await pool.query(`
      UPDATE job_orders
      SET rider_name = COALESCE(NULLIF(rider_name, ''), primary_rider_name, '')
      WHERE rider_name IS NULL OR rider_name = ''
    `);
  }
}

function buildDateFilter(range, customDate) {
  const dateCol = schemaCols.has("delivery_date") ? "delivery_date" : "created_at::date";
  if (range === "today") {
    return { clause: `WHERE ${dateCol} = CURRENT_DATE`, params: [] };
  }
  if (range === "week") {
    return {
      clause: `WHERE ${dateCol} >= CURRENT_DATE - INTERVAL '7 days'`,
      params: [],
    };
  }
  if (range === "custom" && customDate) {
    return { clause: `WHERE ${dateCol} = $1::date`, params: [customDate] };
  }
  return { clause: "", params: [] };
}

function normalizeRecord(r) {
  return {
    id: r.id,
    delivery_date: r.delivery_date || r.created_at || null,
    jo_number: r.jo_number || r.jo_id || "",
    form_type: r.form_type || "MAIN",
    grocery_name: r.grocery_name || "",
    number_of_drops: Number(r.number_of_drops ?? r.drops ?? 1),
    rider_name: r.rider_name || r.primary_rider_name || "",
    secondary_rider_name: r.secondary_rider_name || null,
    ops_approval_status: r.ops_approval_status || r.ops_approval || "Pending",
    audit_approval: r.audit_approval || r.audit_verification || null,
    ops_approver: r.ops_approver || r.approver_name || null,
    remarks: r.remarks || null,
  };
}

app.get("/api/riders", async (_req, res) => {
  try {
    const { rows } = await pool.query("SELECT * FROM riders ORDER BY full_name ASC");
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/riders", async (req, res) => {
  try {
    const fullName = String(req.body.full_name || "").trim();
    const riderType = req.body.rider_type === "BACKUP" ? "BACKUP" : "MAIN";
    if (!fullName) {
      return res.status(400).json({ error: "Rider full name is required." });
    }
    const { rows } = await pool.query(
      `INSERT INTO riders (full_name, rider_type)
       VALUES ($1, $2)
       ON CONFLICT (full_name) DO UPDATE SET rider_type = EXCLUDED.rider_type
       RETURNING *`,
      [fullName, riderType]
    );
    res.status(201).json(rows[0]);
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

    // Build INSERT dynamically based on actual columns present in job_orders
    const entries = [];
    const pushCol = (col, val) => {
      if (schemaCols.has(col)) entries.push([col, val]);
    };

    if (schemaCols.has("delivery_date")) {
      entries.push(["delivery_date", delivery_date || new Date().toISOString().slice(0, 10)]);
    }
    pushCol("jo_number", joId);
    pushCol("form_type", normalizedType);
    pushCol("grocery_name", grocery);
    pushCol("number_of_drops", Math.round(drops));
    pushCol("rider_name", primaryRider);
    pushCol("primary_rider_name", primaryRider);
    pushCol("secondary_rider_name", secondaryRider);
    pushCol("ops_approval_status", opsStatus);
    pushCol("audit_approval", auditVal);
    pushCol("ops_approver", approver_name || null);
    pushCol("remarks", remarks ? String(remarks).trim() : null);

    const colsSql = entries.map(([c]) => `"${c}"`).join(", ");
    const placeholders = entries.map((_, idx) => `$${idx + 1}`).join(", ");
    const values = entries.map(([, v]) => v);

    const { rows } = await pool.query(
      `INSERT INTO job_orders (${colsSql}) VALUES (${placeholders}) RETURNING *`,
      values
    );

    res.status(201).json(normalizeRecord(rows[0]));
  } catch (err) {
    console.error("POST /api/job-orders failed:", err);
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
    const current = normalizeRecord(existingRes.rows[0]);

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

    const updates = [];
    const pushUpdate = (col, val) => {
      if (schemaCols.has(col)) updates.push([col, val]);
    };

    pushUpdate("delivery_date", nextDate);
    pushUpdate("jo_number", nextJo);
    pushUpdate("form_type", nextType);
    pushUpdate("grocery_name", nextGrocery);
    pushUpdate("number_of_drops", nextDrops);
    pushUpdate("rider_name", nextRider);
    pushUpdate("primary_rider_name", nextRider);
    pushUpdate("secondary_rider_name", nextSecondaryRider);
    pushUpdate("ops_approval_status", nextOps);
    pushUpdate("audit_approval", nextAudit);
    pushUpdate("ops_approver", nextApprover);
    pushUpdate("remarks", nextRemarks);

    if (!updates.length) {
      return res.status(400).json({ error: "No updatable columns found." });
    }

    const setClause = updates.map(([c], i) => `"${c}" = $${i + 1}`).join(", ");
    const params = [...updates.map(([, v]) => v), id];

    const { rows } = await pool.query(
      `UPDATE job_orders SET ${setClause} WHERE id = $${params.length} RETURNING *`,
      params
    );

    res.json(normalizeRecord(rows[0]));
  } catch (err) {
    console.error("PATCH /api/job-orders/:id failed:", err);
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
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/dashboard", async (req, res) => {
  try {
    const { range = "all", date = "" } = req.query;
    const { clause, params } = buildDateFilter(range, date);
    const orderCol = schemaCols.has("delivery_date") ? "delivery_date DESC, id DESC" : "id DESC";

    const recordsQuery = await pool.query(
      `SELECT * FROM job_orders ${clause} ORDER BY ${orderCol}`,
      params
    );
    const records = recordsQuery.rows.map(normalizeRecord);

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
    console.error("GET /api/dashboard failed:", err);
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
