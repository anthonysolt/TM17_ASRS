-- Reference data every installation needs, production included: the
-- organisation's initiatives (ids 1-8), user roles, permissions and feature
-- access levels. Safe to run again: every statement is an upsert.
-- It creates no user accounts. Create the first admin by signing up and
-- promoting that account (see README, "Production deployment").
BEGIN;

-- Canonical initiative identifiers. Existing rows are temporarily renamed so
-- the unique name constraint cannot interfere while the ID mapping changes.
UPDATE initiative
SET initiative_name = '__initiative_seed_' || initiative_id::text
WHERE initiative_id BETWEEN 1 AND 8;

INSERT INTO initiative (initiative_id, initiative_name) VALUES
  (1, 'Robotic'),
  (2, 'Bags2School'),
  (3, 'ELA Awards'),
  (4, 'Teacher Proposals'),
  (5, 'E-Gaming & Careers'),
  (6, 'Sporting Activities'),
  (7, 'Product Reimaging'),
  (8, 'Work force Readiness')
ON CONFLICT (initiative_id) DO UPDATE
SET initiative_name = EXCLUDED.initiative_name;

-- Keep future identity-generated initiatives above the explicitly assigned IDs.
SELECT setval(
  pg_get_serial_sequence('initiative', 'initiative_id'),
  GREATEST((SELECT MAX(initiative_id) FROM initiative), 8),
  true
);

INSERT INTO user_type (type, access_rank) VALUES
  ('public', 10),
  ('staff', 50),
  ('admin', 100)
ON CONFLICT (type) DO UPDATE SET access_rank = EXCLUDED.access_rank;

INSERT INTO permission (key, label) VALUES
  ('surveys.take', 'Take Surveys'),
  ('initiatives.manage', 'Initiatives'),
  ('reporting.view', 'Reporting'),
  ('reports.create', 'Report Creation'),
  ('forms.create', 'Form Creation'),
  ('surveys.distribute', 'Survey Distribution'),
  ('goals.manage', 'Goals & Scoring'),
  ('performance.view', 'Performance Dashboard'),
  ('budgets.manage', 'Budget Reporting'),
  ('conflicts.manage', 'Data Conflicts'),
  ('users.manage', 'User Management'),
  ('audit.view', 'Audit Logs'),
  ('import.manage', 'Data Import')
ON CONFLICT (key) DO UPDATE SET label = EXCLUDED.label;

INSERT INTO role_permission (user_type_id, permission_id)
SELECT ut.user_type_id, p.permission_id
FROM user_type ut CROSS JOIN permission p
WHERE ut.type = 'admin'
   OR (ut.type = 'staff' AND p.key IN (
     'surveys.take', 'initiatives.manage', 'reporting.view', 'reports.create',
     'forms.create', 'surveys.distribute', 'goals.manage', 'performance.view'
   ))
   -- Self-registered public accounts may only take surveys.
   OR (ut.type = 'public' AND p.key IN ('surveys.take'))
ON CONFLICT (user_type_id, permission_id) DO NOTHING;

INSERT INTO feature (key, name, description) VALUES
  ('FORM_VIEW', 'View Forms', 'View and fill out forms'),
  ('FORM_EDIT', 'Edit Forms', 'Create and edit form definitions'),
  ('REPORT_VIEW', 'View Reports', 'View generated reports'),
  ('REPORT_CREATE_DEFAULT', 'Create Reports', 'Create and run report templates'),
  ('ADMIN_USERS', 'Manage Users', 'Manage user accounts and permissions'),
  ('GOAL_MANAGE', 'Manage Goals', 'Set and manage initiative goals with scoring criteria'),
  ('REPORT_MANAGE', 'Manage Reports', 'Add, update, delete, and reorder reports')
ON CONFLICT (key) DO UPDATE
SET name = EXCLUDED.name, description = EXCLUDED.description;

INSERT INTO feature_access (feature_id, min_access_rank)
SELECT feature_id,
  CASE key
    WHEN 'FORM_VIEW' THEN 1
    WHEN 'REPORT_VIEW' THEN 10
    WHEN 'FORM_EDIT' THEN 50
    WHEN 'REPORT_CREATE_DEFAULT' THEN 50
    WHEN 'REPORT_MANAGE' THEN 50
    ELSE 100
  END
FROM feature
ON CONFLICT (feature_id) DO UPDATE
SET min_access_rank = EXCLUDED.min_access_rank;

COMMIT;
