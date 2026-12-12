-- PostgREST end-to-end fixture.
--
-- Roles keep the canonical PostgREST split: `authenticator` logs in with a
-- password and both request roles are granted to it. Tables, a view, an enum,
-- JSONB and array columns, a junction table, RPC functions and one row-level
-- security policy cover every resource shape the HTTP phase exercises.

DROP VIEW IF EXISTS book_view;
DROP TABLE IF EXISTS book_tag;
DROP TABLE IF EXISTS notes;
DROP TABLE IF EXISTS books;
DROP TABLE IF EXISTS tags;
DROP TABLE IF EXISTS authors;
DROP FUNCTION IF EXISTS echo_int(integer);
DROP FUNCTION IF EXISTS whoami();
DROP TYPE IF EXISTS book_status;

CREATE ROLE authenticator LOGIN NOINHERIT PASSWORD 'authpass';
CREATE ROLE web_anon NOLOGIN;
CREATE ROLE api_user NOLOGIN;
GRANT web_anon TO authenticator;
GRANT api_user TO authenticator;
GRANT CONNECT ON DATABASE anydb TO authenticator;
GRANT USAGE ON SCHEMA public TO web_anon;
GRANT USAGE ON SCHEMA public TO api_user;

CREATE TYPE book_status AS ENUM ('draft', 'published', 'archived');

CREATE TABLE authors (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL UNIQUE,
  country text,
  meta jsonb DEFAULT '{}'::jsonb
);

CREATE TABLE tags (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  label text NOT NULL UNIQUE
);

CREATE TABLE books (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  author_id bigint NOT NULL REFERENCES authors(id),
  title text NOT NULL,
  price numeric(10, 2) NOT NULL DEFAULT 0,
  status book_status NOT NULL DEFAULT 'draft',
  published boolean NOT NULL DEFAULT false,
  labels text[]
);

CREATE TABLE book_tag (
  book_id bigint NOT NULL REFERENCES books(id),
  tag_id bigint NOT NULL REFERENCES tags(id),
  PRIMARY KEY (book_id, tag_id)
);

CREATE TABLE notes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner text NOT NULL,
  body text NOT NULL
);

ALTER TABLE notes ENABLE ROW LEVEL SECURITY;
CREATE POLICY notes_owner ON notes
  FOR ALL
  USING (owner = current_setting('request.jwt.claims', true)::jsonb ->> 'sub')
  WITH CHECK (owner = current_setting('request.jwt.claims', true)::jsonb ->> 'sub');

CREATE VIEW book_view AS
  SELECT b.id, b.title, b.price, a.name AS author_name
  FROM books b JOIN authors a ON a.id = b.author_id;

CREATE FUNCTION echo_int(p_value integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$
  SELECT p_value;
$$;

CREATE FUNCTION whoami() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT current_user::text;
$$;

GRANT SELECT ON authors TO web_anon;
GRANT SELECT ON tags TO web_anon;
GRANT SELECT ON books TO web_anon;
GRANT SELECT ON book_tag TO web_anon;
GRANT SELECT ON book_view TO web_anon;

GRANT SELECT, INSERT, UPDATE, DELETE ON authors TO api_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON tags TO api_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON books TO api_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON book_tag TO api_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON notes TO api_user;
GRANT SELECT ON notes TO web_anon;
GRANT SELECT ON book_view TO api_user;

GRANT USAGE, SELECT ON SEQUENCE authors_id_seq TO api_user;
GRANT USAGE, SELECT ON SEQUENCE tags_id_seq TO api_user;
GRANT USAGE, SELECT ON SEQUENCE books_id_seq TO api_user;
GRANT USAGE, SELECT ON SEQUENCE notes_id_seq TO api_user;

GRANT EXECUTE ON FUNCTION echo_int(integer) TO web_anon;
GRANT EXECUTE ON FUNCTION echo_int(integer) TO api_user;
GRANT EXECUTE ON FUNCTION whoami() TO web_anon;
GRANT EXECUTE ON FUNCTION whoami() TO api_user;

INSERT INTO authors (name, country, meta) VALUES
  ('Ada', 'UK', '{"era": "victorian"}'),
  ('Grace', 'US', '{"era": "modern"}');
INSERT INTO tags (label) VALUES ('systems'), ('math');
INSERT INTO books (author_id, title, price, status, published, labels) VALUES
  (1, 'Analytical Engine', 12.50, 'published', true, ARRAY['math', 'systems']),
  (2, 'Compiler Notes', 42.00, 'published', true, ARRAY['systems']),
  (1, 'Draft Methods', 5.00, 'draft', false, NULL);
INSERT INTO book_tag (book_id, tag_id) VALUES (1, 1), (1, 2), (2, 1);
INSERT INTO notes (owner, body) VALUES
  ('alice', 'alice private note'),
  ('bob', 'bob private note');
