// Miniflux E2E adapter: runs the real upstream migrations, storage functions
// and API handlers against a live anydbd instance.
package main

import (
	"database/sql"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/lib/pq"
	miniflux "miniflux.app/v2/client"
	"miniflux.app/v2/internal/api"
	"miniflux.app/v2/internal/config"
	"miniflux.app/v2/internal/database"
	"miniflux.app/v2/internal/model"
	"miniflux.app/v2/internal/storage"
	"miniflux.app/v2/internal/worker"
)

const (
	defaultUser     = "anydb"
	defaultPassword = "anydb"
	defaultAdminDB  = "anydb"
	defaultDBName   = "miniflux_e2e"
)

// checkRun carries the connection, store and API user shared by all checks.
type checkRun struct {
	db       *sql.DB
	store    *storage.Storage
	user     *model.User
	password string
}

func main() {
	dsn := flag.String("dsn", os.Getenv("ANYDB_DSN"), "admin connection string (keyword/value form or postgres:// / postgresql:// URI)")
	host := flag.String("host", envOr("ANYDBD_HOST", "127.0.0.1"), "anydbd host")
	port := flag.Int("port", envInt("ANYDBD_PORT", 5432), "anydbd port")
	user := flag.String("user", envOr("ANYDBD_USER", defaultUser), "anydbd user")
	password := flag.String("password", envOr("ANYDBD_PASSWORD", envOr("PGPASSWORD", defaultPassword)), "anydbd password")
	adminDB := flag.String("admin-db", envOr("ANYDBD_ADMIN_DB", defaultAdminDB), "database used to create the test database")
	dbname := flag.String("dbname", defaultDBName, "test database name")
	keep := flag.Bool("keep", false, "keep the test database after the run")
	flag.Parse()

	adminDSN := *dsn
	if adminDSN == "" {
		adminDSN = fmt.Sprintf(
			"host=%s port=%d user=%s password=%s dbname=%s sslmode=disable",
			dsnValue(*host),
			*port,
			dsnValue(*user),
			dsnValue(*password),
			dsnValue(*adminDB),
		)
	}
	adminDSN, err := normalizeDSN(adminDSN)
	if err != nil {
		fail("normalize admin DSN: %v", err)
	}
	targetDSN, err := withDatabaseDSN(adminDSN, *dbname)
	if err != nil {
		fail("build test database DSN: %v", err)
	}

	admin, err := sql.Open("postgres", adminDSN)
	if err != nil {
		fail("open admin connection: %v", err)
	}
	defer admin.Close()

	existed, err := databaseExist(admin, *dbname)
	if err != nil {
		fail("check test database: %v", err)
	}
	if !*keep {
		if _, err := admin.Exec("DROP DATABASE IF EXISTS " + pq.QuoteIdentifier(*dbname)); err != nil {
			fail("drop test database: %v", err)
		}
		existed = false
	}
	if !existed {
		if _, err := admin.Exec("CREATE DATABASE " + pq.QuoteIdentifier(*dbname)); err != nil {
			fail("create test database: %v", err)
		}
	}

	db, err := sql.Open("postgres", targetDSN)
	if err != nil {
		fail("open test database: %v", err)
	}
	defer db.Close()

	if existed {
		if err := resetPublicTables(db); err != nil {
			fail("reset test database: %v", err)
		}
	}

	os.Setenv("DATABASE_URL", targetDSN)
	os.Setenv("FETCHER_ALLOW_PRIVATE_NETWORKS", "1")
	opts, err := config.NewConfigParser().ParseEnvironmentVariables()
	if err != nil {
		fail("parse config: %v", err)
	}
	config.Opts = opts

	if err := database.Migrate(db); err != nil {
		fail("migrate: %v", err)
	}
	if err := database.IsSchemaUpToDate(db); err != nil {
		fail("schema version: %v", err)
	}

	run := &checkRun{
		db:       db,
		store:    storage.NewStorage(db),
		password: "miniflux-e2e-password",
	}
	if err := run.createUser(); err != nil {
		fail("create user: %v", err)
	}

	checkLi := []struct {
		name string
		fn   func(*checkRun) error
	}{
		{"migrations", checkMigration},
		{"ddl", checkDDL},
		{"cursor", checkCursor},
		{"cte-dml", checkCteDml},
		{"users", checkUsers},
		{"categories-feeds", checkFeeds},
		{"search-pagination", checkSearch},
		{"api-handlers", checkAPIHandlers},
		{"api-keys", checkAPIKeys},
		{"entry-status", checkEntryStatus},
		{"archive-history", checkArchiveHistory},
	}
	failed := 0
	for _, check := range checkLi {
		if err := check.fn(run); err != nil {
			failed++
			fmt.Printf("FAIL %s: %v\n", check.name, err)
			continue
		}
		fmt.Printf("ok   %s\n", check.name)
	}
	if failed > 0 {
		fmt.Printf("\nresult: %d check(s) failed\n", failed)
		os.Exit(1)
	}
	fmt.Println("\nresult: all checks passed")
}

// envOr returns the environment value or a fallback.
func envOr(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

// envInt returns an integer environment value or a fallback.
func envInt(key string, fallback int) int {
	value := os.Getenv(key)
	if value == "" {
		return fallback
	}
	parsed, err := strconv.Atoi(value)
	if err != nil {
		return fallback
	}
	return parsed
}

// dsnValue quotes one libpq keyword/value field.
func dsnValue(value string) string {
	escaped := strings.NewReplacer(`\`, `\\`, `'`, `\'`).Replace(value)
	return "'" + escaped + "'"
}

// dsnPair is one decoded libpq keyword/value field.
type dsnPair struct {
	key   string
	value string
}

// normalizeDSN lowercases a PostgreSQL URI scheme so drivers such as lib/pq
// accept mixed-case URIs. Keyword/value strings are returned unchanged.
func normalizeDSN(raw string) (string, error) {
	lowerDSN := strings.ToLower(raw)
	for _, scheme := range []string{"postgres://", "postgresql://"} {
		if strings.HasPrefix(lowerDSN, scheme) {
			normalized := scheme + raw[len(scheme):]
			if _, err := url.Parse(normalized); err != nil {
				return "", fmt.Errorf("parse connection URI: %w", err)
			}
			return normalized, nil
		}
	}
	return raw, nil
}

// withDatabaseDSN points an admin connection string at dbname, handling both
// PostgreSQL URIs and keyword/value strings.
func withDatabaseDSN(adminDSN, dbname string) (string, error) {
	normalized, err := normalizeDSN(adminDSN)
	if err != nil {
		return "", err
	}
	lowerDSN := strings.ToLower(normalized)
	if strings.HasPrefix(lowerDSN, "postgres://") || strings.HasPrefix(lowerDSN, "postgresql://") {
		u, err := url.Parse(normalized)
		if err != nil {
			return "", fmt.Errorf("parse connection URI: %w", err)
		}
		u.Path = "/" + dbname
		return u.String(), nil
	}
	pairLi, err := dsnPairSplit(normalized)
	if err != nil {
		return "", err
	}
	replaced := false
	var out strings.Builder
	for index := range pairLi {
		if strings.EqualFold(pairLi[index].key, "dbname") {
			pairLi[index].value = dbname
			replaced = true
		}
	}
	if !replaced {
		pairLi = append(pairLi, dsnPair{key: "dbname", value: dbname})
	}
	for index, pair := range pairLi {
		if index > 0 {
			out.WriteByte(' ')
		}
		out.WriteString(pair.key)
		out.WriteByte('=')
		out.WriteString(dsnValue(pair.value))
	}
	return out.String(), nil
}

// dsnPairSplit decodes a libpq keyword/value connection string.
func dsnPairSplit(dsn string) ([]dsnPair, error) {
	var pairLi []dsnPair
	index := 0
	for index < len(dsn) {
		for index < len(dsn) && dsnSpace(dsn[index]) {
			index++
		}
		if index >= len(dsn) {
			break
		}
		keyStart := index
		for index < len(dsn) && dsn[index] != '=' && !dsnSpace(dsn[index]) {
			index++
		}
		key := dsn[keyStart:index]
		for index < len(dsn) && dsnSpace(dsn[index]) {
			index++
		}
		if index >= len(dsn) || dsn[index] != '=' {
			return nil, fmt.Errorf("invalid connection field %q", key)
		}
		index++
		for index < len(dsn) && dsnSpace(dsn[index]) {
			index++
		}
		value, next, err := dsnValueParse(dsn, index)
		if err != nil {
			return nil, err
		}
		index = next
		pairLi = append(pairLi, dsnPair{key: key, value: value})
	}
	return pairLi, nil
}

// dsnValueParse decodes one libpq value at index.
func dsnValueParse(dsn string, index int) (string, int, error) {
	var out strings.Builder
	quoted := index < len(dsn) && dsn[index] == '\''
	if quoted {
		index++
	}
	for index < len(dsn) {
		ch := dsn[index]
		if ch == '\\' && index+1 < len(dsn) {
			out.WriteByte(dsn[index+1])
			index += 2
			continue
		}
		if quoted {
			if ch == '\'' {
				return out.String(), index + 1, nil
			}
			out.WriteByte(ch)
			index++
			continue
		}
		if dsnSpace(ch) {
			break
		}
		out.WriteByte(ch)
		index++
	}
	if quoted {
		return "", index, fmt.Errorf("unterminated quoted connection value")
	}
	return out.String(), index, nil
}

// dsnSpace reports whether ch separates two keyword/value fields.
func dsnSpace(ch byte) bool {
	return ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r'
}

// databaseExist reports whether a database with the given name is registered.
func databaseExist(db *sql.DB, name string) (bool, error) {
	var count int
	if err := db.QueryRow("SELECT count(*) FROM pg_database WHERE datname = $1", name).Scan(&count); err != nil {
		return false, err
	}
	return count > 0, nil
}

// resetPublicTables truncates every user table except `schema_version`, so a
// kept database starts from the migrated schema with no leftover rows.
func resetPublicTables(db *sql.DB) error {
	rowLi, err := db.Query(
		`SELECT table_name FROM information_schema.tables
		 WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'schema_version'
		 ORDER BY table_name`,
	)
	if err != nil {
		return err
	}
	var nameLi []string
	for rowLi.Next() {
		var name string
		if err := rowLi.Scan(&name); err != nil {
			rowLi.Close()
			return err
		}
		nameLi = append(nameLi, pq.QuoteIdentifier(name))
	}
	if err := rowLi.Err(); err != nil {
		rowLi.Close()
		return err
	}
	rowLi.Close()
	if len(nameLi) == 0 {
		return nil
	}
	_, err = db.Exec("TRUNCATE " + strings.Join(nameLi, ", "))
	return err
}

// fail reports a fatal setup error.
func fail(format string, args ...any) {
	fmt.Fprintf(os.Stderr, format+"\n", args...)
	os.Exit(1)
}

// createUser creates the administrator shared by storage and API checks.
func (r *checkRun) createUser() error {
	user, err := r.store.CreateUser(&model.UserCreationRequest{
		Username: "miniflux_e2e_admin",
		Password: r.password,
		IsAdmin:  true,
	})
	if err != nil {
		return err
	}
	r.user = user
	return nil
}

// scalar reads one text value, failing when the query returns no row.
func scalar(db *sql.DB, query string, args ...any) (string, error) {
	var value sql.NullString
	if err := db.QueryRow(query, args...).Scan(&value); err != nil {
		return "", err
	}
	if !value.Valid {
		return "", nil
	}
	return value.String, nil
}

// execAll runs a list of statements in order.
func execAll(db *sql.DB, sqlLi ...string) error {
	for _, query := range sqlLi {
		if _, err := db.Exec(query); err != nil {
			return fmt.Errorf("%s: %w", query, err)
		}
	}
	return nil
}

// checkMigration verifies the upstream schema state produced by all migrations.
func checkMigration(r *checkRun) error {
	version, err := scalar(r.db, "SELECT version FROM schema_version")
	if err != nil {
		return err
	}
	if version == "" {
		return fmt.Errorf("schema_version is empty")
	}
	tableCnt, err := scalar(r.db, "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'")
	if err != nil {
		return err
	}
	if tableCnt == "0" {
		return fmt.Errorf("no public tables")
	}
	for _, column := range []string{"gesture_nav", "media_playback_rate", "stylesheet", "custom_js"} {
		got, err := scalar(r.db,
			"SELECT count(*) FROM information_schema.columns WHERE table_name='users' AND column_name=$1",
			column,
		)
		if err != nil {
			return err
		}
		if got != "1" {
			return fmt.Errorf("users.%s is missing", column)
		}
	}
	if _, err := r.db.Exec(
		"INSERT INTO users (username) VALUES ($1) RETURNING id, stylesheet, gesture_nav, media_playback_rate",
		"e2e_default_probe",
	); err != nil {
		return fmt.Errorf("insert user with defaults: %w", err)
	}
	return nil
}

// checkDDL exercises the generic DDL features the migrations depend on.
func checkDDL(r *checkRun) error {
	if err := execAll(r.db,
		"DROP TABLE IF EXISTS ddl_probe2",
		"DROP TABLE IF EXISTS ddl_probe",
		"CREATE TABLE ddl_probe (id serial primary key, label text)",
		"ALTER TABLE ddl_probe RENAME TO ddl_probe2",
		"ALTER TABLE ddl_probe2 ADD COLUMN extra text NOT NULL DEFAULT 'x'",
		"ALTER TABLE ddl_probe2 RENAME extra TO extra2",
		"ALTER TABLE ddl_probe2 ALTER COLUMN extra2 SET DEFAULT 'y'",
	); err != nil {
		return err
	}
	got, err := scalar(r.db, "INSERT INTO ddl_probe2 (label) VALUES ('row') RETURNING extra2")
	if err != nil {
		return err
	}
	if got != "y" {
		return fmt.Errorf("alter column default: got %q, want y", got)
	}
	got, err = scalar(r.db, "SELECT substring('abcdef' for 3)")
	if err != nil {
		return err
	}
	if got != "abc" {
		return fmt.Errorf("substring for: got %q", got)
	}
	got, err = scalar(r.db, "SELECT extract(epoch from now() - now())::text")
	if err != nil {
		return err
	}
	if got != "0" && got != "0.0" && got != "0.000000" {
		return fmt.Errorf("interval extract: got %q", got)
	}
	got, err = scalar(r.db, "SELECT encode(sha256(convert_to('abc', 'UTF8')), 'hex')")
	if err != nil {
		return err
	}
	if got != "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" {
		return fmt.Errorf("sha256/convert_to: got %q", got)
	}
	got, err = scalar(r.db, "SELECT convert_from(convert_to('中文', 'UTF8'), 'UTF8')")
	if err != nil {
		return err
	}
	if got != "中文" {
		return fmt.Errorf("convert roundtrip: got %q", got)
	}
	if err := execAll(r.db, "CREATE EXTENSION IF NOT EXISTS pg_trgm"); err != nil {
		return err
	}
	// Scan into a bool so the check does not depend on the driver rendering
	// PostgreSQL true as "t" or "true" in text form.
	var matched bool
	if err := r.db.QueryRow("SELECT similarity('hello', 'hallo') > 0.2").Scan(&matched); err != nil {
		return err
	}
	if !matched {
		return fmt.Errorf("pg_trgm similarity: got false, want true")
	}
	return nil
}

// checkCursor runs a SQL cursor across statements in one transaction.
func checkCursor(r *checkRun) error {
	tx, err := r.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec("DECLARE e2e_cursor CURSOR FOR SELECT id FROM ddl_probe2 ORDER BY id"); err != nil {
		return err
	}
	var id int64
	if err := tx.QueryRow("FETCH NEXT FROM e2e_cursor").Scan(&id); err != nil {
		return err
	}
	if id == 0 {
		return fmt.Errorf("cursor returned no id")
	}
	if _, err := tx.Exec("CLOSE e2e_cursor"); err != nil {
		return err
	}
	return tx.Commit()
}

// checkCteDml executes the data-modifying CTE shapes used by Miniflux.
func checkCteDml(r *checkRun) error {
	if err := execAll(r.db,
		"DROP TABLE IF EXISTS cte_src",
		"DROP TABLE IF EXISTS cte_dst",
		"CREATE TABLE cte_src (id int8 primary key, label text, keep bool)",
		"CREATE TABLE cte_dst (id int8 primary key, label text)",
		"INSERT INTO cte_src VALUES (1, 'one', false), (2, 'two', true), (3, 'three', false)",
	); err != nil {
		return err
	}
	if _, err := r.db.Exec(`
		WITH moved AS (
			DELETE FROM cte_src WHERE keep IS FALSE RETURNING id, label
		)
		INSERT INTO cte_dst (id, label)
		SELECT id, label FROM moved
		ON CONFLICT (id) DO NOTHING`); err != nil {
		return fmt.Errorf("delete returning cte: %w", err)
	}
	got, err := scalar(r.db, "SELECT count(*) FROM cte_dst")
	if err != nil {
		return err
	}
	if got != "2" {
		return fmt.Errorf("delete returning cte inserted %s rows", got)
	}
	got, err = scalar(r.db, `
		WITH updated AS (
			UPDATE cte_dst SET label = upper(label) RETURNING id
		)
		SELECT count(*) FROM updated`)
	if err != nil {
		return fmt.Errorf("update returning cte: %w", err)
	}
	if got != "2" {
		return fmt.Errorf("update returning cte counted %s rows", got)
	}
	return nil
}

// checkUsers exercises the upstream user repository.
func checkUsers(r *checkRun) error {
	found, err := r.store.UserByUsername(r.user.Username)
	if err != nil {
		return err
	}
	if found == nil || found.ID != r.user.ID {
		return fmt.Errorf("user lookup returned %+v", found)
	}
	if err := r.store.CheckPassword(r.user.Username, r.password); err != nil {
		return fmt.Errorf("password check: %w", err)
	}
	stylesheet := "dark"
	entriesPerPage := 42
	updatedUser := *found
	updatedUser.Stylesheet = stylesheet
	updatedUser.EntriesPerPage = entriesPerPage
	if err := r.store.UpdateUser(&updatedUser); err != nil {
		return err
	}
	updated, err := r.store.UserByID(r.user.ID)
	if err != nil {
		return err
	}
	if updated.Stylesheet != stylesheet || updated.EntriesPerPage != entriesPerPage {
		return fmt.Errorf("updated user settings did not round-trip")
	}
	return nil
}

// checkFeeds creates categories, feeds and entries through the repository.
func checkFeeds(r *checkRun) error {
	category, err := r.store.CreateCategory(r.user.ID, &model.CategoryCreationRequest{Title: "E2E"})
	if err != nil {
		return err
	}
	feed := &model.Feed{
		UserID:   r.user.ID,
		Title:    "E2E feed",
		FeedURL:  "https://example.org/e2e.xml",
		SiteURL:  "https://example.org/",
		Category: &model.Category{ID: category.ID},
	}
	now := time.Now().UTC()
	for index := 1; index <= 5; index++ {
		entry := model.NewEntry()
		entry.Hash = fmt.Sprintf("hash-%d", index)
		entry.Title = fmt.Sprintf("Entry %d", index)
		entry.URL = fmt.Sprintf("https://example.org/%d", index)
		entry.Content = "shared content with zanzibar keyword"
		entry.Status = model.EntryStatusUnread
		entry.Date = now.Add(time.Duration(index) * time.Hour)
		feed.Entries = append(feed.Entries, entry)
	}
	if err := r.store.CreateFeed(feed); err != nil {
		return err
	}
	feedLi, err := r.store.FeedsWithCounters(r.user.ID)
	if err != nil {
		return err
	}
	if len(feedLi) != 1 || feedLi[0].UnreadCount != 5 {
		return fmt.Errorf("feed counters: %+v", feedLi)
	}
	categoryLi, err := r.store.CategoriesWithFeedCount(r.user.ID, "title")
	if err != nil {
		return err
	}
	e2eCategory := -1
	for index, item := range categoryLi {
		if item.Title == "E2E" {
			e2eCategory = index
		}
	}
	if e2eCategory < 0 ||
		categoryLi[e2eCategory].FeedCount == nil ||
		*categoryLi[e2eCategory].FeedCount != 1 {
		return fmt.Errorf("category counters: %+v", categoryLi)
	}
	return nil
}

// checkSearch exercises full-text filtering, ranking and stable pagination.
func checkSearch(r *checkRun) error {
	builder := r.store.NewEntryQueryBuilder(r.user.ID)
	builder.WithSearchQuery("zanzibar")
	builder.WithSorting("published_at", "desc")
	builder.WithLimit(10)
	entryLi, err := builder.GetEntries()
	if err != nil {
		return err
	}
	if len(entryLi) != 5 {
		return fmt.Errorf("search returned %d entries", len(entryLi))
	}
	if entryLi[0].Title != "Entry 5" {
		return fmt.Errorf("search order starts with %q", entryLi[0].Title)
	}
	builder = r.store.NewEntryQueryBuilder(r.user.ID)
	builder.WithSearchQuery("zanzibar")
	builder.WithSorting("published_at", "desc")
	builder.WithLimit(2)
	builder.WithOffset(1)
	entryLi, err = builder.GetEntries()
	if err != nil {
		return err
	}
	if len(entryLi) != 2 || entryLi[0].Title != "Entry 4" {
		return fmt.Errorf("pagination returned %+v", entryTitleLi(entryLi))
	}
	return nil
}

// entryTitleLi renders entry titles for diagnostics.
func entryTitleLi(entryLi model.Entries) []string {
	out := make([]string, 0, len(entryLi))
	for _, entry := range entryLi {
		out = append(out, entry.Title)
	}
	return out
}

// checkEntryStatus marks entries read and flushes the history.
func checkEntryStatus(r *checkRun) error {
	builder := r.store.NewEntryQueryBuilder(r.user.ID)
	builder.WithLimit(10)
	entryLi, err := builder.GetEntries()
	if err != nil {
		return err
	}
	if len(entryLi) < 2 {
		return fmt.Errorf("expected entries for status check")
	}
	entryIDLi := []int64{entryLi[0].ID, entryLi[1].ID}
	visible, err := r.store.SetEntriesStatusAndCountVisible(r.user.ID, entryIDLi, model.EntryStatusRead)
	if err != nil {
		return fmt.Errorf("status and count: %w", err)
	}
	if visible != 2 {
		return fmt.Errorf("visible count = %d", visible)
	}
	readBuilder := r.store.NewEntryQueryBuilder(r.user.ID)
	readBuilder.WithStatuses(model.EntryStatusRead)
	readEntryLi, err := readBuilder.GetEntries()
	if err != nil {
		return err
	}
	if len(readEntryLi) != 2 {
		return fmt.Errorf("read entries = %d", len(readEntryLi))
	}
	if err := r.store.FlushHistory(r.user.ID); err != nil {
		return fmt.Errorf("flush history: %w", err)
	}
	readBuilder = r.store.NewEntryQueryBuilder(r.user.ID)
	readBuilder.WithStatuses(model.EntryStatusRead)
	readEntryLi, err = readBuilder.GetEntries()
	if err != nil {
		return err
	}
	if len(readEntryLi) != 0 {
		return fmt.Errorf("flush history left %d read entries", len(readEntryLi))
	}
	return nil
}

// checkArchiveHistory exercises the archive CTE with a leading SELECT CTE.
func checkArchiveHistory(r *checkRun) error {
	if _, err := r.db.Exec(
		"UPDATE entries SET created_at = now() - interval '40 days' WHERE user_id = $1",
		r.user.ID,
	); err != nil {
		return err
	}
	archived, err := r.store.ArchiveEntries(model.EntryStatusUnread, 30*24*time.Hour, 10)
	if err != nil {
		return fmt.Errorf("archive entries: %w", err)
	}
	if archived != 3 {
		return fmt.Errorf("archived %d entries", archived)
	}
	got, err := scalar(r.db, "SELECT count(*) FROM entry_tombstones")
	if err != nil {
		return err
	}
	if got != "5" {
		return fmt.Errorf("tombstones = %s", got)
	}
	return nil
}

// checkAPIKeys creates a hashed key and authenticates with it.
func checkAPIKeys(r *checkRun) error {
	key, err := r.store.CreateAPIKey(r.user.ID, "e2e")
	if err != nil {
		return err
	}
	user, err := r.store.UserByAPIKey(key.Token)
	if err != nil {
		return err
	}
	if user == nil || user.ID != r.user.ID {
		return fmt.Errorf("api key did not authenticate the user")
	}
	return nil
}

// checkAPIHandlers drives the real API handlers over an in-process server.
func checkAPIHandlers(r *checkRun) error {
	pool := worker.NewPool(r.store, 1)
	defer pool.Shutdown()
	server := httptest.NewServer(api.NewHandler(r.store, pool))
	defer server.Close()

	client := miniflux.NewClient(server.URL, r.user.Username, r.password)
	me, err := client.Me()
	if err != nil {
		return fmt.Errorf("GET /v1/me: %w", err)
	}
	if me.ID != r.user.ID {
		return fmt.Errorf("GET /v1/me returned user %d", me.ID)
	}
	categoryLi, err := client.Categories()
	if err != nil {
		return fmt.Errorf("GET /v1/categories: %w", err)
	}
	if len(categoryLi) == 0 {
		return fmt.Errorf("GET /v1/categories returned no rows")
	}
	feedLi, err := client.Feeds()
	if err != nil {
		return fmt.Errorf("GET /v1/feeds: %w", err)
	}
	if len(feedLi) == 0 {
		return fmt.Errorf("GET /v1/feeds returned no rows")
	}
	feedID := feedLi[0].ID
	entryLi, err := client.FeedEntries(feedID, &miniflux.Filter{Limit: 2})
	if err != nil {
		return fmt.Errorf("GET /v1/feeds/%d/entries: %w", feedID, err)
	}
	if len(entryLi.Entries) != 2 {
		return fmt.Errorf("feed entries = %d", len(entryLi.Entries))
	}
	result, err := client.Entries(&miniflux.Filter{Search: "zanzibar", Limit: 3})
	if err != nil {
		return fmt.Errorf("GET /v1/entries?search: %w", err)
	}
	if len(result.Entries) == 0 {
		return fmt.Errorf("search returned no entries")
	}
	key, err := r.store.CreateAPIKey(r.user.ID, "api-handler")
	if err != nil {
		return err
	}
	request, err := http.NewRequest(http.MethodGet, server.URL+"/v1/me", nil)
	if err != nil {
		return err
	}
	request.Header.Set("X-Auth-Token", key.Token)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return err
	}
	body, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("API key request returned %d: %s", response.StatusCode, body)
	}
	return nil
}
