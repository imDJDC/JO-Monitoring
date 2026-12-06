require("dotenv").config();
const express = require("express");
const cors = require("cors");
const { Pool } = require("pg");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const OPS_PIN = process.env.OPS_PIN || "1234";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : false,
});

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

function normalizeLabel(str) {
  return str
    .trim()
    .replace(/\s+/g, " ")
    .split(" ")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

app.get("/api/riders", async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT id, full_name, rider_type FROM riders WHERE is_active = TRUE ORDER BY full_name ASC"
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to load riders" });
  }
});

app.post("/api/riders", async (req, res) => {
  try {
    const { full_name, rider_type } = req.body;
    if (!full_name || !full_name.trim() || !["MAIN", "BACKUP"].includes(rider_type)) {
      return res.status(400).json({ error: "Valid rider name and type are required" });
    }
    const cleanName = normalizeLabel(full_name);
    const result = await pool.query(
      `INSERT INTO riders (full_name, rider_type)
       VALUES ($1, $2)
       ON CONFLICT (full_name) DO UPDATE SET rider_type = EXCLUDED.rider_type, is_active = TRUE
       RETURNING id, full_name, rider_type`,
      [cleanName, rider_type]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to save rider" });
  }
});

app.post("/api/job-orders", async (req, res) => {
  try {
    const {
      form_type,
      jo_number,
      grocery_name,
      rider_id,
      secondary_rider_name,
      number_of_drops,
      ops_approver,
      audit_approval,
      remarks,
    } = req.body;

    if (!["MAIN", "BACKUP"].includes(form_type)) {
      return res.status(400).json({ error: "Invalid form type" });
    }
    if (!jo_number || !jo_number.trim()) {
      return res.status(400).json({ error: "JO Number is required" });
    }
    if (!grocery_name || !grocery_name.trim()) {
      return res.status(400).json({ error: "Grocery Name is required" });
    }
    if (!rider_id) {
      return res.status(400).json({ error: "Rider's Name is required" });
    }
    const drops = Number(number_of_drops);
    if (!Number.isInteger(drops) || drops < 1) {
      return res.status(400).json({ error: "Number of drops must be at least 1" });
    }
    if (form_type === "BACKUP" && (!secondary_rider_name || !secondary_rider_name.trim())) {
      return res.status(400).json({ error: "Secondary Rider is required for Backup Rider form" });
    }

    const cleanJo = jo_number.trim().toUpperCase();
    const cleanGrocery = normalizeLabel(grocery_name);
    const cleanSecondary =
      form_type === "BACKUP" ? normalizeLabel(secondary_rider_name) : null;
    const cleanOpsApprover =
      ops_approver && ops_approver !== "Select Option" ? ops_approver.trim() : null;

    let cleanAuditApproval = "NOT_APPLICABLE";
    if (form_type === "MAIN") {
      if (audit_approval === "Approved") cleanAuditApproval = "APPROVED";
      else if (audit_approval === "Not Approved") cleanAuditApproval = "NOT_APPROVED";
      else cleanAuditApproval = "PENDING";
    }

    const result = await pool.query(
      `INSERT INTO job_orders (
        form_type, jo_number, grocery_name, rider_id, secondary_rider_name,
        number_of_drops, ops_approver, audit_approval, remarks
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING *`,
      [
        form_type,
        cleanJo,
        cleanGrocery,
        Number(rider_id),
        cleanSecondary,
        drops,
        cleanOpsApprover,
        cleanAuditApproval,
        remarks ? remarks.trim() : null,
      ]
    );

    res.status(201).json(result.rows[0]);
  } catch (err) {
    if (err.code === "23505") {
      return res.status(409).json({ error: "JO Number already exists" });
    }
    console.error(err);
    res.status(500).json({ error: "Failed to submit Job Order" });
  }
});

app.patch("/api/job-orders/:id", async (req, res) => {
  try {
    const providedPin = req.headers["x-ops-pin"];
    if (OPS_PIN && providedPin !== OPS_PIN) {
      return res.status(401).json({ error: "Invalid Ops PIN" });
    }

    const { id } = req.params;
    const { ops_approver, audit_approval } = req.body;

    let sql;
    let params;

    if (ops_approver !== undefined) {
      const cleanOps =
        ops_approver && ops_approver !== "Select Option" ? ops_approver.trim() : null;
      sql = "UPDATE job_orders SET ops_approver = $1 WHERE id = $2 RETURNING *";
      params = [cleanOps, Number(id)];
    } else if (audit_approval !== undefined) {
      sql = "UPDATE job_orders SET audit_approval = $1 WHERE id = $2 RETURNING *";
      params = [audit_approval, Number(id)];
    } else {
      return res.status(400).json({ error: "No valid field to update" });
    }

    const result = await pool.query(sql, params);
    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Job Order not found" });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update Job Order" });
  }
});

app.get("/api/dashboard", async (req, res) => {
  try {
    const { range = "all", date } = req.query;
    let whereClause = "";
    const params = [];

    if (range === "today") {
      whereClause = "WHERE jo.delivery_date = CURRENT_DATE";
    } else if (range === "week") {
      whereClause = "WHERE jo.delivery_date >= CURRENT_DATE - INTERVAL '7 days'";
    } else if (range === "custom" && date) {
      params.push(date);
      whereClause = "WHERE jo.delivery_date = $1";
    }

    const kpiRes = await pool.query(
      `SELECT
        COUNT(*)::int AS total_job_orders,
        COUNT(*) FILTER (WHERE jo.ops_approver IS NOT NULL)::int AS ops_approved,
        COUNT(*) FILTER (
          WHERE jo.audit_approval = 'NOT_APPROVED'
             OR jo.ops_approver IS NULL
             OR (jo.form_type = 'MAIN' AND jo.audit_approval = 'PENDING')
        )::int AS pending_or_reject,
        COALESCE(SUM(jo.number_of_drops), 0)::int AS total_drops
      FROM job_orders jo
      ${whereClause}`,
      params
    );

    const dropsRes = await pool.query(
      `SELECT
        r.full_name AS rider_name,
        jo.grocery_name,
        SUM(jo.number_of_drops)::int AS total_drops
      FROM job_orders jo
      JOIN riders r ON r.id = jo.rider_id
      ${whereClause}
      GROUP BY r.full_name, jo.grocery_name
      ORDER BY r.full_name ASC, jo.grocery_name ASC`,
      params
    );

    const recordsRes = await pool.query(
      `SELECT
        jo.id,
        jo.form_type,
        jo.jo_number,
        jo.grocery_name,
        r.full_name AS rider_name,
        jo.secondary_rider_name,
        jo.number_of_drops,
        jo.ops_approver,
        jo.audit_approval,
        jo.remarks,
        jo.delivery_date,
        jo.created_at
      FROM job_orders jo
      JOIN riders r ON r.id = jo.rider_id
      ${whereClause}
      ORDER BY jo.created_at DESC
      LIMIT 250`,
      params
    );

    const groceriesRes = await pool.query(
      "SELECT DISTINCT grocery_name FROM job_orders ORDER BY grocery_name ASC LIMIT 100"
    );

    res.json({
      kpis: kpiRes.rows[0],
      dropsPerRiderPerGrocery: dropsRes.rows,
      records: recordsRes.rows,
      knownGroceries: groceriesRes.rows.map((g) => g.grocery_name),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to load dashboard data" });
  }
});

app.listen(PORT, () => {
  console.log(\`Server running on http://localhost:\${PORT}\`);
});
