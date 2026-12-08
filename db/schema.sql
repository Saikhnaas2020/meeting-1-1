-- My 1:1 — PostgreSQL schema
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 80),
  initials      text NOT NULL CHECK (char_length(initials) BETWEEN 1 AND 3),
  email         text NOT NULL UNIQUE CHECK (email = lower(email)),
  password_hash text NOT NULL,
  department    text,
  job_title     text,
  manager_id    uuid REFERENCES users(id) ON DELETE SET NULL,
  role          text NOT NULL CHECK (role IN ('employee', 'manager', 'hr')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (manager_id IS NULL OR manager_id <> id)
);
CREATE INDEX IF NOT EXISTS users_manager_idx ON users(manager_id);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);

-- recipient_type = 'manager': recipient_id is the requester's direct manager.
-- recipient_type = 'hr': handled by the HR team; recipient_id is set to the HR
-- user who confirms / proposes a time.
CREATE TABLE IF NOT EXISTS meetings (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requester_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_type   text NOT NULL CHECK (recipient_type IN ('manager', 'hr')),
  recipient_id     uuid REFERENCES users(id) ON DELETE SET NULL,
  topics           text[] NOT NULL CHECK (cardinality(topics) BETWEEN 1 AND 6),
  note             text CHECK (char_length(note) <= 240),
  meeting_date     date NOT NULL,
  meeting_time     text NOT NULL CHECK (meeting_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  backup_time      text CHECK (backup_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  proposed_time    text CHECK (proposed_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  duration_minutes int  NOT NULL DEFAULT 30 CHECK (duration_minutes BETWEEN 15 AND 120),
  mode             text NOT NULL CHECK (mode IN ('in_person', 'teams')),
  status           text NOT NULL CHECK (status IN ('pending', 'proposed', 'confirmed', 'completed', 'cancelled')),
  request_key      uuid UNIQUE,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (recipient_type = 'hr' OR recipient_id IS NOT NULL),
  CHECK (status <> 'proposed' OR proposed_time IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS meetings_requester_idx ON meetings(requester_id);
CREATE INDEX IF NOT EXISTS meetings_recipient_idx ON meetings(recipient_id);
CREATE INDEX IF NOT EXISTS meetings_type_status_idx ON meetings(recipient_type, status);

CREATE TABLE IF NOT EXISTS meeting_history (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  meeting_id  uuid NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  actor_id    uuid REFERENCES users(id) ON DELETE SET NULL,
  action      text NOT NULL,
  from_status text,
  to_status   text,
  details     jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS meeting_history_meeting_idx ON meeting_history(meeting_id);

-- Visible ONLY to author_id. Never joined into lists, metrics or other users' responses.
CREATE TABLE IF NOT EXISTS private_notes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  meeting_id uuid NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  author_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content    text NOT NULL CHECK (char_length(content) BETWEEN 1 AND 5000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (meeting_id, author_id)
);

CREATE TABLE IF NOT EXISTS action_items (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  meeting_id   uuid NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  title        text NOT NULL CHECK (char_length(title) BETWEEN 2 AND 200),
  owner_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_by   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  due_date     date,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS action_items_meeting_idx ON action_items(meeting_id);
CREATE INDEX IF NOT EXISTS action_items_owner_idx ON action_items(owner_id);

CREATE TABLE IF NOT EXISTS conversation_pulse (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  meeting_id    uuid NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  respondent_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rating        int  NOT NULL CHECK (rating BETWEEN 1 AND 5),
  next_step     text NOT NULL CHECK (next_step IN ('yes', 'partly', 'no')),
  feedback      text CHECK (char_length(feedback) <= 500),
  submitted_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (meeting_id, respondent_id)
);

CREATE TABLE IF NOT EXISTS notifications (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  meeting_id uuid REFERENCES meetings(id) ON DELETE CASCADE,
  message    text NOT NULL,
  read_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications(user_id, read_at);

CREATE TABLE IF NOT EXISTS activity_log (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id    uuid REFERENCES users(id) ON DELETE SET NULL,
  entity_type text NOT NULL,
  entity_id   uuid,
  action      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS activity_log_entity_idx ON activity_log(entity_type, entity_id);

-- ---------- v2: manager / HR initiated conversations ----------
-- employee_id: the employee the conversation is about (always the "employee side").
-- initiator:   who started it. The other side confirms or proposes a new time.
-- meeting_type: drives the conversation guide (questions, feedback structure, tips).
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS employee_id uuid REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS initiator text NOT NULL DEFAULT 'employee'
  CHECK (initiator IN ('employee', 'manager', 'hr'));
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS meeting_type text NOT NULL DEFAULT 'general'
  CHECK (meeting_type IN ('general', 'career', 'performance', 'wellbeing', 'recognition',
                          'stay_interview', 'onboarding', 'retention', 'support'));
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS purpose text CHECK (char_length(purpose) <= 300);
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS agenda text[] NOT NULL DEFAULT '{}'
  CHECK (cardinality(agenda) <= 10);
UPDATE meetings SET employee_id = requester_id WHERE employee_id IS NULL;
ALTER TABLE meetings ALTER COLUMN employee_id SET NOT NULL;
CREATE INDEX IF NOT EXISTS meetings_employee_idx ON meetings(employee_id);
-- Older employee requests: derive the guide type from their topics.
UPDATE meetings SET meeting_type = CASE
    WHEN 'Карьер, хөгжил' = ANY(topics) THEN 'career'
    WHEN 'Ажлын гүйцэтгэл' = ANY(topics) THEN 'performance'
    WHEN 'Ажлын ачаалал' = ANY(topics) OR 'Ажил, амьдралын тэнцвэр' = ANY(topics) THEN 'wellbeing'
    WHEN 'Халамж, хангамж' = ANY(topics) OR 'Ажлын орчин' = ANY(topics) THEN 'support'
    ELSE 'general' END
  WHERE initiator = 'employee' AND meeting_type = 'general';

-- ---------- v3: shared notes, two-key summary, off the record, growth history ----------
-- shared_notes: visible to both sides of the meeting (unlike private_notes).
-- summary: drafted by either side; stored as "confirmed" only when BOTH sides approve.
-- off_record: nothing about the conversation is stored and no suggestions run.
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS shared_notes text CHECK (char_length(shared_notes) <= 5000);
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS summary text CHECK (char_length(summary) <= 3000);
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS summary_employee_ok boolean NOT NULL DEFAULT false;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS summary_staff_ok boolean NOT NULL DEFAULT false;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS off_record boolean NOT NULL DEFAULT false;

-- Pulse: "were you heard?" (1-5); next_step becomes optional.
ALTER TABLE conversation_pulse ADD COLUMN IF NOT EXISTS heard int CHECK (heard BETWEEN 1 AND 5);
ALTER TABLE conversation_pulse ALTER COLUMN next_step DROP NOT NULL;

-- Personal growth history: owned by the employee, visible only to them.
CREATE TABLE IF NOT EXISTS growth_entries (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  meeting_id uuid REFERENCES meetings(id) ON DELETE SET NULL,
  kind       text NOT NULL CHECK (kind IN ('tip', 'feedback', 'recognition', 'goal')),
  content    text NOT NULL CHECK (char_length(content) BETWEEN 2 AND 600),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS growth_entries_user_idx ON growth_entries(user_id, created_at);

-- The employee reviews their own summary (and may comment) before HR reads it.
CREATE TABLE IF NOT EXISTS summary_reviews (
  user_id     uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  comment     text CHECK (char_length(comment) <= 1000)
);
