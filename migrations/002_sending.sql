-- Automatic sending. OFF until someone turns it on in the dashboard.
CREATE TABLE IF NOT EXISTS sending_state (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  reason TEXT NOT NULL DEFAULT '',            -- why it is off, in plain words
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  bounces_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(), -- moves only when a bounce was shown to Rafael
  last_run_at TIMESTAMPTZ,
  last_result TEXT NOT NULL DEFAULT ''        -- what the last run did, or why it could not work
);
INSERT INTO sending_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- One line per email. It is written BEFORE Gmail is asked to send, and the UNIQUE rule makes
-- a second first email (or a second follow-up) to the same address impossible.
CREATE TABLE IF NOT EXISTS sent_emails (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL,                        -- lower case
  kind TEXT NOT NULL CHECK (kind IN ('first', 'follow_up')),
  company TEXT NOT NULL DEFAULT '',
  thread_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (email, kind)
);
