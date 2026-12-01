-- Tables for the attendance portal (already created in Supabase).
CREATE SCHEMA attendance_portal;
CREATE TABLE attendance_portal.users (id SERIAL PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'employee' CHECK (role IN ('employee','admin')), created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'utc','YYYY-MM-DD HH24:MI:SS'));
CREATE TABLE attendance_portal.sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES attendance_portal.users(id) ON DELETE CASCADE, expires_at BIGINT NOT NULL);
CREATE TABLE attendance_portal.attendance (user_id INTEGER NOT NULL REFERENCES attendance_portal.users(id) ON DELETE CASCADE, date TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('present','wfh','leave')), note TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'utc','YYYY-MM-DD HH24:MI:SS'), PRIMARY KEY (user_id,date));
