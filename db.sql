CREATE TABLE IF NOT EXISTS riders (
    id SERIAL PRIMARY KEY,
    full_name VARCHAR(100) NOT NULL UNIQUE,
    rider_type VARCHAR(20) NOT NULL CHECK (rider_type IN ('MAIN', 'BACKUP')),
    is_active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS job_orders (
    id SERIAL PRIMARY KEY,
    form_type VARCHAR(20) NOT NULL CHECK (form_type IN ('MAIN', 'BACKUP')),
    jo_number VARCHAR(50) NOT NULL UNIQUE,
    grocery_name VARCHAR(150) NOT NULL,
    rider_id INT NOT NULL REFERENCES riders(id),
    secondary_rider_name VARCHAR(100),
    number_of_drops INT NOT NULL CHECK (number_of_drops > 0),
    ops_approver VARCHAR(100),
    audit_approval VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CHECK (audit_approval IN ('PENDING', 'APPROVED', 'NOT_APPROVED', 'NOT_APPLICABLE')),
    remarks TEXT,
    delivery_date DATE NOT NULL DEFAULT CURRENT_DATE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_jo_delivery_date ON job_orders (delivery_date DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_jo_rider_grocery ON job_orders (rider_id, grocery_name);

INSERT INTO riders (full_name, rider_type) VALUES
    ('Juan Dela Cruz', 'MAIN'),
    ('Carlo Reyes', 'MAIN'),
    ('Miguel Santos', 'BACKUP'),
    ('Paolo Mendoza', 'BACKUP')
ON CONFLICT (full_name) DO NOTHING;
