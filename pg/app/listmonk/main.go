// Listmonk E2E adapter: runs the real upstream schema, migrations, prepared
// queries and core workflows against a live anydbd instance.
package main

import (
	"database/sql"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/gofrs/uuid/v5"
	"github.com/jmoiron/sqlx"
	"github.com/knadh/goyesql/v2"
	goyesqlx "github.com/knadh/goyesql/v2/sqlx"
	"github.com/knadh/koanf/v2"
	"github.com/knadh/listmonk/internal/auth"
	"github.com/knadh/listmonk/internal/core"
	"github.com/knadh/listmonk/internal/i18n"
	"github.com/knadh/listmonk/internal/migrations"
	"github.com/knadh/listmonk/models"
	"github.com/knadh/stuffbin"
	"github.com/lib/pq"
	null "gopkg.in/volatiletech/null.v6"
)

const (
	defaultDBName = "listmonk_e2e"
	version       = "v6.2.0"
)

// harness carries the shared database handles and upstream core instance.
type harness struct {
	db       *sqlx.DB
	q        *models.Queries
	core     *core.Core
	log      *log.Logger
	listID   int
	optin    int
	tplID    int
	subID    int
	sub2ID   int
	subUUID  string
	campID   int
	campUUID string
	roleID   int
}

func main() {
	dsn := flag.String("dsn", os.Getenv("ANYDB_DSN"), "admin connection string")
	host := flag.String("host", envOr("ANYDBD_HOST", "127.0.0.1"), "anydbd host")
	port := flag.Int("port", envInt("ANYDBD_PORT", 5432), "anydbd port")
	user := flag.String("user", envOr("ANYDBD_USER", "anydb"), "anydbd user")
	password := flag.String("password", envOr("ANYDBD_PASSWORD", envOr("PGPASSWORD", "secret")), "anydbd password")
	adminDB := flag.String("admin-db", envOr("ANYDBD_ADMIN_DB", "anydb"), "database used to create the test database")
	dbname := flag.String("dbname", defaultDBName, "test database name")
	refDir := flag.String("ref", "../../../../ref/eco/app/listmonk", "listmonk source directory")
	keep := flag.Bool("keep", false, "keep the test database after the run")
	flag.Parse()

	ref, err := filepath.Abs(*refDir)
	if err != nil {
		fail("resolve ref dir: %v", err)
	}
	adminDSN := *dsn
	if adminDSN == "" {
		adminDSN = fmt.Sprintf(
			"host=%s port=%d user=%s password=%s dbname=%s sslmode=disable",
			dsnValue(*host), *port, dsnValue(*user), dsnValue(*password), dsnValue(*adminDB),
		)
	}
	adminDSN, err = normalizeDSN(adminDSN)
	if err != nil {
		fail("normalize admin DSN: %v", err)
	}
	targetDSN, err := withDatabaseDSN(adminDSN, *dbname)
	if err != nil {
		fail("build test DSN: %v", err)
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

	db, err := sqlx.Open("postgres", targetDSN)
	if err != nil {
		fail("open test database: %v", err)
	}
	// Upstream runs every connection in unsafe mode so `campaigns.*` scans
	// ignore progress columns the model does not expose.
	db = db.Unsafe()
	defer db.Close()
	db.SetMaxOpenConns(4)
	db.SetMaxIdleConns(4)

	fs, err := localFS(ref)
	if err != nil {
		fail("mount upstream assets: %v", err)
	}

	// Fresh install: the current schema plus the recorded migration version.
	schema, err := fs.Read("/schema.sql")
	if err != nil {
		fail("read schema.sql: %v", err)
	}
	if _, err := db.Exec(string(schema)); err != nil {
		fail("install schema: %v", err)
	}
	if err := recordMigrationVersion(version, db); err != nil {
		fail("record migration version: %v", err)
	}

	// Every upstream statement must prepare on a fresh install.
	qMap, err := readQueries(fs)
	if err != nil {
		fail("read queries: %v", err)
	}
	if _, err := prepareQueries(qMap, db); err != nil {
		fail("prepare fresh-install queries: %v", err)
	}

	// Simulate an older database and run every migration up to the current
	// version through the real internal/migrations functions.
	if _, err := db.Exec(`UPDATE settings SET value='["v4.1.0"]'::JSONB WHERE key='migrations'`); err != nil {
		fail("reset migration version: %v", err)
	}
	ko := koanf.New(".")
	migList := []struct {
		version string
		fn      func(*sqlx.DB, stuffbin.FileSystem, *koanf.Koanf, *log.Logger) error
	}{
		{"v5.0.0", migrations.V5_0_0},
		{"v5.1.0", migrations.V5_1_0},
		{"v6.0.0", migrations.V6_0_0},
		{"v6.1.0", migrations.V6_1_0},
		{"v6.2.0", migrations.V6_2_0},
	}
	migLog := log.New(os.Stderr, "migration: ", 0)
	for _, mig := range migList {
		if err := mig.fn(db, fs, ko, migLog); err != nil {
			fail("migration %s: %v", mig.version, err)
		}
		if err := recordMigrationVersion(mig.version, db); err != nil {
			fail("record migration %s: %v", mig.version, err)
		}
	}

	// Re-prepare after DDL so the workflow statements bind the final catalog.
	q, err := prepareQueries(qMap, db)
	if err != nil {
		fail("prepare workflow queries: %v", err)
	}

	lang, err := fs.Read("/i18n/en.json")
	if err != nil {
		fail("read i18n: %v", err)
	}
	i18, err := i18n.New(lang)
	if err != nil {
		fail("parse i18n: %v", err)
	}
	logger := log.New(os.Stderr, "listmonk: ", 0)
	c := core.New(&core.Opt{
		Constants: core.Constants{
			SendOptinConfirmation: false,
			CacheSlowQueries:      false,
			BounceActions: map[string]struct {
				Count  int
				Action string
			}{
				"hard":      {Count: 2, Action: "blocklist"},
				"soft":      {Count: 3, Action: "unsubscribe"},
				"complaint": {Count: 1, Action: "blocklist"},
			},
		},
		I18n:    i18,
		DB:      db,
		Queries: q,
		Log:     logger,
	}, &core.Hooks{
		SendOptinConfirmation: func(models.Subscriber, []int) (int, error) { return 0, nil },
	})

	run := &harness{db: db, q: q, core: c, log: logger}
	checkLi := []struct {
		name string
		fn   func(*harness) error
	}{
		{"fresh-install", checkFreshInstall},
		{"migrations", checkMigrations},
		{"enum-range", checkEnumRange},
		{"lists", checkLists},
		{"roles", checkRoles},
		{"users", checkUsers},
		{"templates", checkTemplates},
		{"subscribers", checkSubscribers},
		{"segmentation", checkSegmentation},
		{"campaigns", checkCampaigns},
		{"next-campaigns", checkNextCampaigns},
		{"analytics", checkAnalytics},
		{"bounces", checkBounces},
		{"gdpr-export", checkGDPR},
		{"matviews", checkMatViews},
		{"settings", checkSettings},
		{"db-info", checkDBInfo},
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

func envOr(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func envInt(key string, fallback int) int {
	value := os.Getenv(key)
	if value == "" {
		return fallback
	}
	parsed, err := strconvAtoi(value)
	if err != nil {
		return fallback
	}
	return parsed
}

func fail(format string, args ...any) {
	fmt.Fprintf(os.Stderr, format+"\n", args...)
	os.Exit(1)
}

// localFS mounts the upstream repository read-only through stuffbin aliases.
func localFS(ref string) (stuffbin.FileSystem, error) {
	fileLi := []string{
		filepath.Join(ref, "queries") + ":queries",
		filepath.Join(ref, "schema.sql") + ":schema.sql",
		filepath.Join(ref, "permissions.json") + ":permissions.json",
		filepath.Join(ref, "static", "email-templates") + ":static/email-templates",
		filepath.Join(ref, "i18n") + ":i18n",
	}
	return stuffbin.NewLocalFS("/", fileLi...)
}

func readQueries(fs stuffbin.FileSystem) (goyesql.Queries, error) {
	out := goyesql.Queries{}
	fileLi, err := fs.Glob(path.Join("/queries", "*.sql"))
	if err != nil {
		return nil, err
	}
	for _, file := range fileLi {
		raw, err := fs.Read(file)
		if err != nil {
			return nil, err
		}
		parsed, err := goyesql.ParseBytes(raw)
		if err != nil {
			return nil, err
		}
		for key, value := range parsed {
			out[key] = value
		}
	}
	return out, nil
}

func prepareQueries(src goyesql.Queries, db *sqlx.DB) (*models.Queries, error) {
	countQuery := "get-campaign-analytics-counts"
	linkSel := "*"
	// Copy the map so the templated statements survive repeated preparation.
	qMap := make(goyesql.Queries, len(src)+3)
	for key, value := range src {
		qMap[key] = value
	}
	qMap["get-campaign-view-counts"] = &goyesql.Query{
		Query: fmt.Sprintf(qMap[countQuery].Query, "campaign_views"),
		Tags:  map[string]string{"name": "get-campaign-view-counts"},
	}
	qMap["get-campaign-click-counts"] = &goyesql.Query{
		Query: fmt.Sprintf(qMap[countQuery].Query, "link_clicks"),
		Tags:  map[string]string{"name": "get-campaign-click-counts"},
	}
	linkQuery := *qMap["get-campaign-link-counts"]
	linkQuery.Query = fmt.Sprintf(linkQuery.Query, linkSel)
	qMap["get-campaign-link-counts"] = &linkQuery
	var q models.Queries
	if err := goyesqlx.ScanToStruct(&q, qMap, db); err != nil {
		return nil, err
	}
	return &q, nil
}

func recordMigrationVersion(ver string, db *sqlx.DB) error {
	_, err := db.Exec(fmt.Sprintf(`INSERT INTO settings (key, value)
		VALUES('migrations', '["%s"]'::JSONB)
		ON CONFLICT (key) DO UPDATE SET value = settings.value || EXCLUDED.value`, ver))
	return err
}

func checkFreshInstall(h *harness) error {
	var count int
	if err := h.db.Get(&count, `SELECT count(*) FROM pg_type WHERE typtype='e'`); err != nil {
		return err
	}
	if count < 14 {
		return fmt.Errorf("found %d enum types, want at least 14", count)
	}
	for _, view := range []string{
		"mat_dashboard_charts", "mat_dashboard_counts", "mat_list_subscriber_stats",
	} {
		if err := h.db.Get(&count, `SELECT count(*) FROM pg_matviews WHERE matviewname=$1`, view); err != nil {
			return err
		}
		if count != 1 {
			return fmt.Errorf("materialized view %s is missing", view)
		}
	}
	return nil
}

func checkMigrations(h *harness) error {
	var raw []byte
	if err := h.db.Get(&raw, `SELECT value FROM settings WHERE key='migrations'`); err != nil {
		return err
	}
	var verLi []string
	if err := json.Unmarshal(raw, &verLi); err != nil {
		return err
	}
	for _, want := range []string{"v4.1.0", "v5.0.0", "v6.2.0"} {
		found := false
		for _, ver := range verLi {
			if ver == want {
				found = true
				break
			}
		}
		if !found {
			return fmt.Errorf("migration %s not recorded in %v", want, verLi)
		}
	}
	var tplCnt int
	if err := h.db.Get(&tplCnt, `SELECT count(*) FROM templates`); err != nil {
		return err
	}
	if tplCnt < 1 {
		return fmt.Errorf("templates after migrations = %d", tplCnt)
	}
	return nil
}

func checkEnumRange(h *harness) error {
	var ok bool
	if err := h.db.Get(&ok, `SELECT 'blocklisted' = ANY(ENUM_RANGE(NULL::subscriber_status)::TEXT[])`); err != nil {
		return err
	}
	if !ok {
		return fmt.Errorf("enum_range does not contain blocklisted")
	}
	var statuses pq.StringArray
	if err := h.db.Get(&statuses, `SELECT ENUM_RANGE(NULL::campaign_status)::TEXT[]`); err != nil {
		return err
	}
	if len(statuses) != 6 {
		return fmt.Errorf("campaign_status labels = %v", statuses)
	}
	var encoded pq.StringArray
	if err := h.db.Get(&encoded, `SELECT $1::campaign_status[]`, pq.StringArray{"draft", "running"}); err != nil {
		return fmt.Errorf("campaign_status[] encode: %w", err)
	}
	if len(encoded) != 2 || encoded[0] != "draft" {
		return fmt.Errorf("campaign_status[] roundtrip = %v", encoded)
	}
	return nil
}

func checkRoles(h *harness) error {
	// The schema seeds no roles; upstream creates the primordial super admin
	// during install. Mirror it so users have a valid role to reference.
	super, err := h.core.CreateRole(auth.Role{
		Name: null.String{String: "Super Admin", Valid: true},
		Permissions: []string{
			auth.PermListGetAll, auth.PermListManageAll, auth.PermSubscribersGetAll,
			auth.PermSubscribersManage, auth.PermSubscribersImport, auth.PermSubscribersSqlQuery,
			auth.PermTxSend, auth.PermCampaignsGetAll, auth.PermCampaignsGetAnalytics,
			auth.PermCampaignsManageAll, auth.PermCampaignsSend, auth.PermBouncesGet,
			auth.PermBouncesManage, auth.PermMediaGet, auth.PermMediaManage,
			auth.PermTemplatesGet, auth.PermTemplatesManage, auth.PermUsersGet,
			auth.PermUsersManage, auth.PermRolesGet, auth.PermRolesManage,
			auth.PermSettingsGet, auth.PermSettingsManage, auth.PermSettingsMaintain,
		},
	})
	if err != nil {
		return fmt.Errorf("create super admin role: %w", err)
	}
	h.roleID = super.ID
	roleLi, err := h.core.GetRoles()
	if err != nil {
		return err
	}
	if len(roleLi) == 0 {
		return fmt.Errorf("no roles")
	}
	role, err := h.core.CreateRole(auth.Role{
		Name:        null.String{String: "E2E Role", Valid: true},
		Permissions: []string{auth.PermSubscribersGet, auth.PermCampaignsGet},
	})
	if err != nil {
		return fmt.Errorf("create role: %w", err)
	}
	if role.ID == 0 {
		return fmt.Errorf("created role has no id")
	}
	found, err := h.core.GetRole(role.ID)
	if err != nil {
		return err
	}
	if len(found.Permissions) != 2 {
		return fmt.Errorf("role permissions = %v", found.Permissions)
	}
	lr, err := h.core.CreateListRole(auth.ListRole{Name: null.String{String: "E2E List Role", Valid: true}})
	if err != nil {
		return fmt.Errorf("create list role: %w", err)
	}
	if err := h.core.UpsertListPermissions(lr.ID, []auth.ListPermission{{
		ID:          h.listID,
		Permissions: pq.StringArray{auth.PermListGet, auth.PermListManage},
	}}); err != nil {
		return fmt.Errorf("upsert list permissions: %w", err)
	}
	listRoleLi, err := h.core.GetListRoles()
	if err != nil {
		return err
	}
	var listRole *auth.ListRole
	for index := range listRoleLi {
		if listRoleLi[index].ID == lr.ID {
			listRole = &listRoleLi[index]
			break
		}
	}
	if listRole == nil {
		return fmt.Errorf("list role %d missing from %d roles", lr.ID, len(listRoleLi))
	}
	if len(listRole.Lists) != 1 {
		return fmt.Errorf("list role %d lists = %+v", lr.ID, listRole.Lists)
	}
	perm := listRole.Lists[0]
	if perm.ID != h.listID {
		return fmt.Errorf("list permission id = %d, want %d", perm.ID, h.listID)
	}
	want := []string{auth.PermListGet, auth.PermListManage}
	if len(perm.Permissions) != len(want) {
		return fmt.Errorf("list permissions = %v", perm.Permissions)
	}
	for index := range want {
		if perm.Permissions[index] != want[index] {
			return fmt.Errorf("list permissions = %v, want %v", perm.Permissions, want)
		}
	}
	return nil
}

func checkLists(h *harness) error {
	list, err := h.core.CreateList(models.List{
		Name:        "E2E List",
		Type:        models.ListTypePrivate,
		Optin:       models.ListOptinSingle,
		Status:      models.ListStatusActive,
		Tags:        []string{"e2e", "test"},
		Description: "listmonk e2e",
	})
	if err != nil {
		return fmt.Errorf("create list: %w", err)
	}
	if list.ID == 0 || list.UUID == "" {
		return fmt.Errorf("created list = %+v", list)
	}
	h.listID = list.ID
	optin, err := h.core.CreateList(models.List{
		Name:   "E2E Double Optin",
		Type:   models.ListTypePublic,
		Optin:  models.ListOptinDouble,
		Status: models.ListStatusActive,
	})
	if err != nil {
		return fmt.Errorf("create optin list: %w", err)
	}
	h.optin = optin.ID
	got, err := h.core.GetList(list.ID, "")
	if err != nil {
		return err
	}
	if got.Name != list.Name {
		return fmt.Errorf("get list = %q", got.Name)
	}
	listLi, err := h.core.GetLists("", "", true, nil)
	if err != nil {
		return err
	}
	if len(listLi) < 2 {
		return fmt.Errorf("get lists = %d", len(listLi))
	}
	queryLi, total, err := h.core.QueryLists("", "", "", "", nil, "name", "asc", true, nil, 0, 10)
	if err != nil {
		return fmt.Errorf("query lists: %w", err)
	}
	if total < 2 || len(queryLi) == 0 {
		return fmt.Errorf("query lists total=%d rows=%d", total, len(queryLi))
	}
	typLi, err := h.core.GetListTypes([]int{list.ID}, nil)
	if err != nil {
		return err
	}
	if typLi[list.ID] != models.ListTypePrivate {
		return fmt.Errorf("list type = %v", typLi)
	}
	updated, err := h.core.UpdateList(list.ID, models.List{
		Name:        "E2E List Renamed",
		Type:        models.ListTypePrivate,
		Optin:       models.ListOptinSingle,
		Status:      models.ListStatusActive,
		Tags:        []string{"e2e"},
		Description: "updated",
	})
	if err != nil {
		return err
	}
	if updated.Name != "E2E List Renamed" {
		return fmt.Errorf("updated list = %q", updated.Name)
	}
	return nil
}

func checkUsers(h *harness) error {
	password := "listmonk-e2e-password"
	user, err := h.core.CreateUser(auth.User{
		Username:      "e2e_admin",
		Password:      null.String{String: password, Valid: true},
		PasswordLogin: true,
		Email:         null.String{String: "e2e@example.org", Valid: true},
		Name:          "E2E Admin",
		Type:          auth.UserTypeUser,
		UserRoleID:    h.roleID,
		Status:        auth.UserStatusEnabled,
	})
	if err != nil {
		return fmt.Errorf("create user: %w", err)
	}
	login, err := h.core.LoginUser("e2e_admin", password)
	if err != nil {
		return fmt.Errorf("bcrypt login: %w", err)
	}
	if login.ID != user.ID {
		return fmt.Errorf("login user id = %d", login.ID)
	}
	if _, err := h.core.LoginUser("e2e_admin", "wrong-password"); err == nil {
		return fmt.Errorf("wrong password unexpectedly logged in")
	}
	got, err := h.core.GetUser(user.ID, "", "")
	if err != nil {
		return err
	}
	if got.Username != "e2e_admin" {
		return fmt.Errorf("get user = %q", got.Username)
	}
	userLi, err := h.core.GetUsers()
	if err != nil {
		return err
	}
	if len(userLi) == 0 {
		return fmt.Errorf("no users")
	}
	apiUser, err := h.core.CreateUser(auth.User{
		Username:   "e2e_api",
		Type:       auth.UserTypeAPI,
		UserRoleID: h.roleID,
		Status:     auth.UserStatusEnabled,
	})
	if err != nil {
		return fmt.Errorf("create api user: %w", err)
	}
	if apiUser.Password.String == "" {
		return fmt.Errorf("api token not returned")
	}
	if err := h.core.SetTwoFA(user.ID, "totp", "SECRET"); err != nil {
		return fmt.Errorf("set twofa: %w", err)
	}
	if err := h.core.UpdateUserLogin(user.ID, "https://example.org/avatar.png"); err != nil {
		return fmt.Errorf("update login: %w", err)
	}
	if err := h.core.DeleteUserSessions(user.ID, ""); err != nil {
		return fmt.Errorf("delete sessions: %w", err)
	}
	if _, err := h.core.UpdateUserProfile(user.ID, auth.User{
		Name:          "E2E Admin Updated",
		Email:         null.String{String: "e2e2@example.org", Valid: true},
		PasswordLogin: true,
		Password:      null.String{Valid: false},
	}); err != nil {
		return fmt.Errorf("update profile: %w", err)
	}
	return nil
}

func checkTemplates(h *harness) error {
	tplLi, err := h.core.GetTemplates("", false)
	if err != nil {
		return err
	}
	if len(tplLi) == 0 {
		return fmt.Errorf("no templates after install")
	}
	tpl, err := h.core.CreateTemplate(
		"E2E Template",
		models.TemplateTypeCampaign,
		"",
		[]byte(`<html><body>{{ template "content" . }}</body></html>`),
		null.String{Valid: false},
	)
	if err != nil {
		return fmt.Errorf("create template: %w", err)
	}
	if err := h.core.SetDefaultTemplate(tpl.ID); err != nil {
		return fmt.Errorf("set default template: %w", err)
	}
	got, err := h.core.GetTemplate(tpl.ID, false)
	if err != nil {
		return err
	}
	if !got.IsDefault {
		return fmt.Errorf("template is not default")
	}
	if _, err := h.core.UpdateTemplate(tpl.ID, "E2E Template 2", "", []byte("hello"), null.String{Valid: false}); err != nil {
		return fmt.Errorf("update template: %w", err)
	}
	// Keep this template for campaign creation.
	h.tplID = tpl.ID
	return nil
}

// tplID is kept on the harness for campaign creation.
func (h *harness) templateID() int { return h.tplID }

func checkSubscribers(h *harness) error {
	sub, _, err := h.core.InsertSubscriber(models.Subscriber{
		Email:   "sub1@example.org",
		Name:    "Subscriber One",
		Status:  models.SubscriberStatusEnabled,
		Attribs: models.JSON{"plan": "e2e"},
	}, []int{h.listID}, nil, true, false)
	if err != nil {
		return fmt.Errorf("insert subscriber: %w", err)
	}
	if sub.ID == 0 {
		return fmt.Errorf("subscriber has no id")
	}
	h.subID = sub.ID
	h.subUUID = sub.UUID

	// Batch upsert a second subscriber into both lists.
	uu, err := uuid.NewV4()
	if err != nil {
		return err
	}
	if _, err := h.q.UpsertSubscriber.Exec(
		uu.String(), "sub2@example.org", "Subscriber Two",
		[]byte(`{"plan":"e2e"}`), pq.Array([]int{h.listID, h.optin}),
		models.SubscriptionStatusConfirmed, true, true,
	); err != nil {
		return fmt.Errorf("upsert subscriber: %w", err)
	}
	subLi, err := h.core.GetSubscribersByEmail([]string{"sub2@example.org"})
	if err != nil {
		return err
	}
	if len(subLi) != 1 {
		return fmt.Errorf("get subscribers by email = %d", len(subLi))
	}
	h.sub2ID = subLi[0].ID

	has, err := h.core.HasSubscriberLists([]int{h.subID}, []int{h.listID})
	if err != nil {
		return err
	}
	if !has[h.subID] {
		return fmt.Errorf("has subscriber list = false")
	}
	if err := h.core.AddSubscriptions([]int{h.subID}, []int{h.optin}, models.SubscriptionStatusUnconfirmed); err != nil {
		return fmt.Errorf("add subscriptions: %w", err)
	}
	subs, err := h.core.GetSubscriptions(h.subID, "", true)
	if err != nil {
		return err
	}
	if len(subs) < 2 {
		return fmt.Errorf("subscriptions = %d", len(subs))
	}
	if err := h.core.UnsubscribeLists([]int{h.subID}, []int{h.optin}, nil); err != nil {
		return fmt.Errorf("unsubscribe: %w", err)
	}
	if err := h.core.DeleteSubscriptions([]int{h.subID}, []int{h.optin}); err != nil {
		return fmt.Errorf("delete subscription: %w", err)
	}
	if _, err := h.core.UpdateSubscriber(h.subID, models.Subscriber{
		Email:   "sub1@example.org",
		Name:    "Subscriber One Updated",
		Status:  models.SubscriberStatusEnabled,
		Attribs: models.JSON{"plan": "e2e", "tier": "gold"},
	}); err != nil {
		return fmt.Errorf("update subscriber: %w", err)
	}
	if _, _, err := h.core.UpdateSubscriberWithLists(h.subID, models.Subscriber{
		Email:   "sub1@example.org",
		Name:    "Subscriber One Updated",
		Status:  models.SubscriberStatusEnabled,
		Attribs: models.JSON{"plan": "e2e"},
	}, []int{h.listID, h.optin}, nil, true, false, false, nil, false); err != nil {
		return fmt.Errorf("update subscriber with lists: %w", err)
	}
	got, err := h.core.GetSubscriber(h.subID, "", "")
	if err != nil {
		return err
	}
	if got.Name != "Subscriber One Updated" {
		return fmt.Errorf("subscriber name = %q", got.Name)
	}
	if err := h.core.BlocklistSubscribers([]int{h.sub2ID}); err != nil {
		return fmt.Errorf("blocklist subscribers: %w", err)
	}
	blocked, err := h.core.GetSubscriber(h.sub2ID, "", "")
	if err != nil {
		return err
	}
	if blocked.Status != models.SubscriberStatusBlockListed {
		return fmt.Errorf("blocklisted status = %q", blocked.Status)
	}
	return nil
}

func checkSegmentation(h *harness) error {
	subLi, total, err := h.core.QuerySubscribers(
		"", "subscribers.name ILIKE '%Subscriber%'", []int{h.listID},
		"", "desc", "created_at", 0, 10,
	)
	if err != nil {
		return fmt.Errorf("query subscribers: %w", err)
	}
	if total == 0 || len(subLi) == 0 {
		return fmt.Errorf("segmentation total=%d rows=%d", total, len(subLi))
	}
	export, err := h.core.ExportSubscribers("", "subscribers.status = 'enabled'", nil, []int{h.listID}, "", 10)
	if err != nil {
		return fmt.Errorf("export subscribers: %w", err)
	}
	batch, err := export()
	if err != nil {
		return err
	}
	if len(batch) == 0 {
		return fmt.Errorf("export returned no rows")
	}
	// Segmentation mutations by query exercise the raw template dry run.
	if err := h.core.AddSubscriptionsByQuery("", "subscribers.id = "+itoa(h.subID), []int{h.listID}, []int{h.optin}, models.SubscriptionStatusConfirmed, ""); err != nil {
		return fmt.Errorf("add subscriptions by query: %w", err)
	}
	if err := h.core.UnsubscribeListsByQuery("", "subscribers.id = "+itoa(h.subID), []int{h.listID}, []int{h.optin}, ""); err != nil {
		return fmt.Errorf("unsubscribe by query: %w", err)
	}
	if err := h.core.DeleteSubscriptionsByQuery("", "subscribers.id = "+itoa(h.subID), []int{h.listID}, []int{h.optin}, ""); err != nil {
		return fmt.Errorf("delete subscriptions by query: %w", err)
	}
	if err := h.core.BlocklistSubscribersByQuery("", "subscribers.id = "+itoa(h.sub2ID), []int{h.listID}, ""); err != nil {
		return fmt.Errorf("blocklist by query: %w", err)
	}
	return nil
}

func checkCampaigns(h *harness) error {
	camp, err := h.core.CreateCampaign(models.Campaign{
		Type:        models.CampaignTypeRegular,
		Name:        "E2E Campaign",
		Subject:     "Hello {{ .Subscriber.Name }}",
		FromEmail:   "news@example.org",
		Body:        "<p>Hello {{ .Subscriber.Name }}</p>",
		ContentType: models.CampaignContentTypeHTML,
		SendAt:      null.TimeFrom(time.Now().Add(-time.Minute)),
		Headers:     models.Headers{{"X-E2E": "1"}},
		Attribs:     models.JSON{"plan": "e2e"},
		Tags:        []string{"e2e"},
		Messenger:   "email",
		TemplateID:  null.IntFrom(h.templateID()),
		Archive:     true,
		ArchiveSlug: null.String{String: "e2e-campaign", Valid: true},
		ArchiveMeta: json.RawMessage(`{"title":"E2E"}`),
		BodySource:  null.String{Valid: false},
	}, []int{h.listID}, nil)
	if err != nil {
		return fmt.Errorf("create campaign: %w", err)
	}
	if camp.ID == 0 {
		return fmt.Errorf("campaign has no id")
	}
	h.campID = camp.ID
	h.campUUID = camp.UUID
	got, err := h.core.GetCampaign(camp.ID, "", "")
	if err != nil {
		return err
	}
	if got.Name != camp.Name {
		return fmt.Errorf("get campaign = %q", got.Name)
	}
	campLi, total, err := h.core.QueryCampaigns("", nil, nil, "created_at", "desc", true, nil, 0, 10)
	if err != nil {
		return fmt.Errorf("query campaigns: %w", err)
	}
	if total == 0 || len(campLi) == 0 {
		return fmt.Errorf("query campaigns total=%d rows=%d", total, len(campLi))
	}
	has, err := h.core.CampaignHasLists(camp.ID, []int{h.listID})
	if err != nil {
		return err
	}
	if !has {
		return fmt.Errorf("campaign has lists = false")
	}
	if _, err := h.core.UpdateCampaign(camp.ID, models.Campaign{
		Type:        models.CampaignTypeRegular,
		Name:        "E2E Campaign Updated",
		Subject:     "Hello again",
		FromEmail:   "news@example.org",
		Body:        "<p>Updated</p>",
		ContentType: models.CampaignContentTypeHTML,
		SendAt:      null.TimeFrom(time.Now().Add(-time.Minute)),
		Headers:     models.Headers{{"X-E2E": "2"}},
		Attribs:     models.JSON{"plan": "e2e"},
		Tags:        []string{"e2e"},
		Messenger:   "email",
		TemplateID:  null.IntFrom(h.templateID()),
		Archive:     true,
		ArchiveSlug: null.String{String: "e2e-campaign", Valid: true},
		ArchiveMeta: json.RawMessage(`{"title":"E2E"}`),
		BodySource:  null.String{Valid: false},
	}, []int{h.listID, h.optin}, nil); err != nil {
		return fmt.Errorf("update campaign: %w", err)
	}
	if _, err := h.core.UpdateCampaignStatus(camp.ID, models.CampaignStatusScheduled); err != nil {
		return fmt.Errorf("schedule campaign: %w", err)
	}
	if _, err := h.core.GetCampaignForPreview(camp.ID, h.templateID()); err != nil {
		return fmt.Errorf("campaign preview: %w", err)
	}
	return nil
}

func checkNextCampaigns(h *harness) error {
	campLi := []models.Campaign{}
	if err := h.q.NextCampaigns.Select(&campLi, pq.Int64Array{}, pq.Int64Array{}); err != nil {
		return fmt.Errorf("next campaigns: %w", err)
	}
	if len(campLi) == 0 {
		return fmt.Errorf("next campaigns returned no rows")
	}
	runLi := []struct {
		CampaignID       int    `db:"campaign_id"`
		CampaignType     string `db:"campaign_type"`
		LastSubscriberID int    `db:"last_subscriber_id"`
		MaxSubscriberID  int    `db:"max_subscriber_id"`
		ListID           int    `db:"list_id"`
	}{}
	if err := h.q.GetRunningCampaign.Select(&runLi, h.campID); err != nil {
		return fmt.Errorf("get running campaign: %w", err)
	}
	if len(runLi) == 0 {
		return fmt.Errorf("running campaign missing")
	}
	subLi := []models.Subscriber{}
	listIDs := []int{}
	for _, item := range runLi {
		listIDs = append(listIDs, item.ListID)
	}
	if err := h.q.NextCampaignSubscribers.Select(
		&subLi, runLi[0].CampaignID, runLi[0].CampaignType,
		runLi[0].LastSubscriberID, runLi[0].MaxSubscriberID,
		pq.Array(listIDs), 10,
	); err != nil {
		return fmt.Errorf("next campaign subscribers: %w", err)
	}
	if len(subLi) == 0 {
		return fmt.Errorf("next campaign subscribers returned none")
	}
	if archived, _, err := h.core.GetArchivedCampaigns(0, 10); err != nil {
		return fmt.Errorf("archived campaigns: %w", err)
	} else if len(archived) == 0 {
		return fmt.Errorf("no archived campaigns")
	}
	if _, err := h.q.UpdateCampaignCounts.Exec(h.campID, 5, 1, subLi[0].ID); err != nil {
		return fmt.Errorf("update campaign counts: %w", err)
	}
	if _, err := h.q.UpdateCampaignArchive.Exec(h.campID, true, "e2e-campaign", h.templateID(), []byte(`{"title":"E2E"}`)); err != nil {
		return fmt.Errorf("update campaign archive: %w", err)
	}
	return nil
}

func checkAnalytics(h *harness) error {
	if err := h.core.RegisterCampaignView(h.campUUID, h.subUUID); err != nil {
		return fmt.Errorf("register view: %w", err)
	}
	var link struct {
		UUID string `db:"uuid"`
	}
	if err := h.q.CreateLink.Get(&link, uuid.Must(uuid.NewV4()).String(), "https://example.org/link2"); err != nil {
		return fmt.Errorf("create link: %w", err)
	}
	clicked, err := h.core.RegisterCampaignLinkClick(link.UUID, h.campUUID, h.subUUID)
	if err != nil {
		return fmt.Errorf("register click: %w", err)
	}
	if clicked == "" {
		return fmt.Errorf("register click returned no url")
	}
	from := time.Now().Add(-24 * time.Hour).Format("2006-01-02 15:04:05")
	to := time.Now().Add(time.Hour).Format("2006-01-02 15:04:05")
	views, err := h.core.GetCampaignAnalyticsCounts([]int{h.campID}, "views", from, to)
	if err != nil {
		return fmt.Errorf("view counts: %w", err)
	}
	if len(views) == 0 {
		return fmt.Errorf("view counts empty")
	}
	clicks, err := h.core.GetCampaignAnalyticsCounts([]int{h.campID}, "clicks", from, to)
	if err != nil {
		return fmt.Errorf("click counts: %w", err)
	}
	if len(clicks) == 0 {
		return fmt.Errorf("click counts empty")
	}
	links, err := h.core.GetCampaignAnalyticsLinks([]int{h.campID}, "clicks", from, to)
	if err != nil {
		return fmt.Errorf("link counts: %w", err)
	}
	if len(links) == 0 {
		return fmt.Errorf("link counts empty")
	}
	viewExport := h.core.ExportCampaignViews(time.Now().Add(-24*time.Hour), 10)
	if _, err := viewExport(); err != nil {
		return fmt.Errorf("export views: %w", err)
	}
	clickExport := h.core.ExportCampaignLinkClicks(time.Now().Add(-24*time.Hour), 10)
	if _, err := clickExport(); err != nil {
		return fmt.Errorf("export clicks: %w", err)
	}
	if _, err := h.core.GetRunningCampaignStats(); err != nil {
		return fmt.Errorf("running campaign stats: %w", err)
	}
	// The individual-tracking analytics template groups unique pairs with
	// `DISTINCT ON` and `DATE_TRUNC`; run the same shape directly.
	rowLi, err := h.db.Query(`SELECT DISTINCT ON (subscriber_id, campaign_id)
		subscriber_id, campaign_id, DATE_TRUNC('hour', created_at)
		FROM campaign_views
		ORDER BY subscriber_id, campaign_id, 3`)
	if err != nil {
		return fmt.Errorf("distinct-on analytics: %w", err)
	}
	rowLi.Close()
	return nil
}

func checkBounces(h *harness) error {
	rec := models.Bounce{
		Type:           models.BounceTypeHard,
		Source:         "e2e",
		Meta:           json.RawMessage(`{"code":550}`),
		CreatedAt:      time.Now(),
		SubscriberUUID: h.subUUID,
		Email:          "sub1@example.org",
		CampaignUUID:   h.campUUID,
	}
	if err := h.core.RecordBounce(rec); err != nil {
		return fmt.Errorf("record bounce: %w", err)
	}
	bounceLi, total, err := h.core.QueryBounces(0, h.subID, "", "created_at", "desc", 0, 10)
	if err != nil {
		return fmt.Errorf("query bounces: %w", err)
	}
	if total == 0 || len(bounceLi) == 0 {
		return fmt.Errorf("query bounces total=%d rows=%d", total, len(bounceLi))
	}
	if _, err := h.core.GetBounce(bounceLi[0].ID); err != nil {
		return fmt.Errorf("get bounce: %w", err)
	}
	if err := h.core.BlocklistBouncedSubscribers(); err != nil {
		return fmt.Errorf("blocklist bounced: %w", err)
	}
	if err := h.core.DeleteSubscriberBounces(h.subID, ""); err != nil {
		return fmt.Errorf("delete subscriber bounces: %w", err)
	}
	return nil
}

func checkGDPR(h *harness) error {
	profile, err := h.core.GetSubscriberProfileForExport(h.subID, "")
	if err != nil {
		return fmt.Errorf("export profile: %w", err)
	}
	if len(profile.Profile) == 0 || string(profile.Profile) == "{}" {
		return fmt.Errorf("profile export = %s", profile.Profile)
	}
	activity, err := h.core.GetSubscriberActivity(h.subID)
	if err != nil {
		return fmt.Errorf("subscriber activity: %w", err)
	}
	if len(activity.CampaignViews) == 0 {
		return fmt.Errorf("activity views empty")
	}
	return nil
}

func checkMatViews(h *harness) error {
	if err := h.core.RefreshMatViews(true); err != nil {
		return fmt.Errorf("refresh matviews: %w", err)
	}
	for _, name := range []string{"mat_dashboard_charts", "mat_dashboard_counts", "mat_list_subscriber_stats"} {
		if err := h.core.RefreshMatView(name, false); err != nil {
			return fmt.Errorf("refresh %s: %w", name, err)
		}
	}
	charts, err := h.core.GetDashboardCharts()
	if err != nil {
		return fmt.Errorf("dashboard charts: %w", err)
	}
	if len(charts) == 0 {
		return fmt.Errorf("dashboard charts empty")
	}
	counts, err := h.core.GetDashboardCounts()
	if err != nil {
		return fmt.Errorf("dashboard counts: %w", err)
	}
	if len(counts) == 0 {
		return fmt.Errorf("dashboard counts empty")
	}
	return nil
}

func checkSettings(h *harness) error {
	if _, err := h.core.GetSettings(); err != nil {
		return fmt.Errorf("get settings: %w", err)
	}
	if _, err := h.q.UpdateSettings.Exec([]byte(`{"app.site_name":"\"E2E\""}`)); err != nil {
		return fmt.Errorf("update settings: %w", err)
	}
	if err := h.core.UpdateSettingsByKey("app.lang", json.RawMessage(`"en"`)); err != nil {
		return fmt.Errorf("update settings by key: %w", err)
	}
	return nil
}

func checkDBInfo(h *harness) error {
	var info []byte
	if err := h.db.Get(&info, h.q.GetDBInfo); err != nil {
		return fmt.Errorf("get db info: %w", err)
	}
	if len(info) == 0 {
		return fmt.Errorf("db info empty")
	}
	return nil
}

// --- libpq connection-string helpers ---------------------------------------

func dsnValue(value string) string {
	escaped := strings.NewReplacer(`\`, `\\`, `'`, `\'`).Replace(value)
	return "'" + escaped + "'"
}

func normalizeDSN(raw string) (string, error) {
	lower := strings.ToLower(raw)
	for _, scheme := range []string{"postgres://", "postgresql://"} {
		if strings.HasPrefix(lower, scheme) {
			normalized := scheme + raw[len(scheme):]
			if _, err := url.Parse(normalized); err != nil {
				return "", err
			}
			return normalized, nil
		}
	}
	return raw, nil
}

func withDatabaseDSN(adminDSN, dbname string) (string, error) {
	normalized, err := normalizeDSN(adminDSN)
	if err != nil {
		return "", err
	}
	lower := strings.ToLower(normalized)
	if strings.HasPrefix(lower, "postgres://") || strings.HasPrefix(lower, "postgresql://") {
		u, err := url.Parse(normalized)
		if err != nil {
			return "", err
		}
		u.Path = "/" + dbname
		return u.String(), nil
	}
	pairLi, err := dsnPairSplit(normalized)
	if err != nil {
		return "", err
	}
	replaced := false
	for index := range pairLi {
		if strings.EqualFold(pairLi[index].key, "dbname") {
			pairLi[index].value = dbname
			replaced = true
		}
	}
	if !replaced {
		pairLi = append(pairLi, dsnPair{key: "dbname", value: dbname})
	}
	var out strings.Builder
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

type dsnPair struct {
	key   string
	value string
}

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

func dsnSpace(ch byte) bool {
	return ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r'
}

func databaseExist(db *sql.DB, name string) (bool, error) {
	var count int
	if err := db.QueryRow("SELECT count(*) FROM pg_database WHERE datname = $1", name).Scan(&count); err != nil {
		return false, err
	}
	return count > 0, nil
}

func strconvAtoi(value string) (int, error) {
	var out int
	_, err := fmt.Sscanf(value, "%d", &out)
	return out, err
}

func itoa(value int) string {
	return fmt.Sprintf("%d", value)
}
