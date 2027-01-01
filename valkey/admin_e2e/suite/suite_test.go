// Top-level orchestration of the headless Tiny RDM administration suite.
//
// Subtests run in dependency order against one saved connection profile and
// one production anydbd listener started by run.js.

package admin_e2e

import (
	"reflect"
	"strconv"
	"strings"
	"testing"

	"tinyrdm/backend/services"
	"tinyrdm/backend/types"
)

func TestAdminE2E(t *testing.T) {
	f := fixture
	f.open(t)
	t.Run("profile", func(t *testing.T) { profileCheck(t, f) })
	t.Run("seed", func(t *testing.T) { seedAll(t, f) })
	t.Run("server info", func(t *testing.T) { serverInfoCheck(t, f) })
	t.Run("database list", func(t *testing.T) { databaseListCheck(t, f) })
	t.Run("dbsize", func(t *testing.T) { dbsizeCheck(t, f) })
	t.Run("scan type", func(t *testing.T) { scanTypeCheck(t, f) })
	t.Run("key type", func(t *testing.T) { keyTypeCheck(t, f) })
	t.Run("key detail", func(t *testing.T) { keyDetailCheck(t, f) })
	t.Run("binary round trip", func(t *testing.T) { binaryCheck(t, f) })
	t.Run("search index", func(t *testing.T) { searchCheck(t, f) })
	t.Run("client list", func(t *testing.T) { clientCheck(t, f) })
	t.Run("config and memory", func(t *testing.T) { configCheck(t, f) })
	t.Run("slowlog", func(t *testing.T) { slowlogCheck(t, f) })
	t.Run("monitor", func(t *testing.T) { monitorCheck(t, f) })
	t.Run("pubsub", func(t *testing.T) { pubsubCheck(t, f) })
	t.Run("dump and restore", func(t *testing.T) { dumpCheck(t, f) })
	t.Run("rename", func(t *testing.T) { renameCheck(t, f) })
	t.Run("sparse database", func(t *testing.T) { sparseCheck(t, f) })
	t.Run("memory growth", func(t *testing.T) { memoryGrowthCheck(t, f) })
	t.Run("profile cleanup", func(t *testing.T) { cleanupCheck(t, f) })
}

// profileCheck proves the saved profile and the browser handshake are real.
func profileCheck(t *testing.T, f *fixtureState) {
	t.Helper()
	list := services.Connection().ListConnection()
	connLi, ok := list.Data.(types.Connections)
	if !ok {
		t.Fatalf("ListConnection data has type %T", list.Data)
	}
	if len(connLi) != 1 {
		t.Fatalf("ListConnection returned %d profiles, want 1", len(connLi))
	}
	got := connLi[0]
	if got.Name != connName || got.Addr != f.host || got.Port != f.port {
		t.Fatalf("profile endpoint %s:%d/%s, want %s:%d/%s",
			got.Addr, got.Port, got.Name, f.host, f.port, connName)
	}
	if got.LoadSize != loadSize || got.DBFilterType != "show" {
		t.Fatalf("profile load/filter %d/%q", got.LoadSize, got.DBFilterType)
	}
	one := services.Connection().GetConnection(connName)
	respCheck(t, one, "GetConnection")
	conn, ok := one.Data.(*types.Connection)
	if !ok {
		t.Fatalf("GetConnection data has type %T", one.Data)
	}
	if conn.Password != f.password || conn.LastDB != dbMain {
		t.Fatalf("profile password/lastDB mismatch")
	}
	if !reflect.DeepEqual(conn.DBFilterList, []int{dbMain, dbSparse}) {
		t.Fatalf("profile DB filter %v", conn.DBFilterList)
	}
	data := respDataMap(t, services.Browser().OpenConnection(connName), "OpenConnection")
	dbLi, ok := data["db"].([]types.ConnectionDB)
	if !ok || len(dbLi) != 2 {
		t.Fatalf("OpenConnection db list %T/%d", data["db"], len(dbLi))
	}
	if data["lastDB"].(int) != dbMain || data["view"].(int) != 0 {
		t.Fatalf("OpenConnection lastDB/view %v/%v", data["lastDB"], data["view"])
	}
	if data["version"].(string) != "9.2.2" {
		t.Fatalf("OpenConnection version %v", data["version"])
	}
}

// serverInfoCheck reads every section Tiny RDM renders from one INFO call.
func serverInfoCheck(t *testing.T, f *fixtureState) {
	t.Helper()
	resp := services.Browser().ServerInfo(connName)
	respCheck(t, resp, "ServerInfo")
	info, ok := resp.Data.(map[string]map[string]string)
	if !ok {
		t.Fatalf("ServerInfo data has type %T", resp.Data)
	}
	server := info["Server"]
	if server["redis_version"] != "9.2.2" || server["valkey_version"] != "9.2.2" {
		t.Fatalf("INFO server version %v", server)
	}
	if server["resp_version"] != "2" {
		t.Fatalf("INFO server resp_version %q, want 2", server["resp_version"])
	}
	memory := info["Memory"]
	if memory["maxmemory"] != "0" || memory["maxmemory_policy"] != "noeviction" {
		t.Fatalf("INFO memory policy %v", memory)
	}
	used, err := strconv.ParseInt(memory["used_memory"], 10, 64)
	if err != nil || used <= 0 {
		t.Fatalf("INFO memory used_memory %q", memory["used_memory"])
	}
	cpu := info["CPU"]
	sys, err_sys := strconv.ParseFloat(cpu["used_cpu_sys"], 64)
	user, err_user := strconv.ParseFloat(cpu["used_cpu_user"], 64)
	if err_sys != nil || err_user != nil || sys+user <= 0 {
		t.Fatalf("INFO cpu %v", cpu)
	}
	keyspace := dbInfoParse(t, info["Keyspace"][dbName(dbMain)])
	if keyspace["keys"] != 30 || keyspace["expires"] != 1 {
		t.Fatalf("INFO keyspace %s %v", dbName(dbMain), info["Keyspace"][dbName(dbMain)])
	}
	if keyspace["avg_ttl"] <= 0 || keyspace["avg_ttl"] > ttlSeconds*1000 {
		t.Fatalf("INFO keyspace avg_ttl %d", keyspace["avg_ttl"])
	}
	client_cnt, err := strconv.Atoi(info["Clients"]["connected_clients"])
	if err != nil || client_cnt < 2 {
		t.Fatalf("INFO clients %v", info["Clients"])
	}
	cmd_cnt, err := strconv.ParseInt(info["Stats"]["total_commands_processed"], 10, 64)
	if err != nil || cmd_cnt <= 0 {
		t.Fatalf("INFO stats %v", info["Stats"])
	}
}

// databaseListCheck reads the filtered DB list after the seed exists.
func databaseListCheck(t *testing.T, f *fixtureState) {
	t.Helper()
	data := respDataMap(t, services.Browser().OpenConnection(connName), "OpenConnection")
	dbLi, ok := data["db"].([]types.ConnectionDB)
	if !ok || len(dbLi) != 2 {
		t.Fatalf("OpenConnection db list %T/%d", data["db"], len(dbLi))
	}
	main, sparse := dbLi[0], dbLi[1]
	if main.Name != dbName(dbMain) || main.Index != dbMain || main.MaxKeys != 30 {
		t.Fatalf("dbMain entry %+v", main)
	}
	if main.Expires != 1 || main.AvgTTL <= 0 {
		t.Fatalf("dbMain expiry entry %+v", main)
	}
	if sparse.Name != "db1000000" || sparse.Index != dbSparse || sparse.MaxKeys != 0 {
		t.Fatalf("db1000000 entry %+v", sparse)
	}
}

func dbsizeCheck(t *testing.T, f *fixtureState) {
	t.Helper()
	if size := f.cli.do(t, "DBSIZE").intOf(t); size != 30 {
		t.Fatalf("DBSIZE %d, want 30", size)
	}
}

// scanTypeCheck exercises SCAN MATCH/COUNT/TYPE and exact-key lookup.
func scanTypeCheck(t *testing.T, f *fixtureState) {
	t.Helper()
	data := respDataMap(t, services.Browser().LoadNextKeys(
		connName, dbMain, "adm:str:*", "string", false), "LoadNextKeys string")
	keyLi, ok := data["keys"].([]any)
	if !ok || len(keyLi) != stringKeyCnt {
		t.Fatalf("SCAN TYPE string returned %T/%d", data["keys"], len(keyLi))
	}
	if data["maxKeys"].(int64) != stringKeyCnt || data["end"].(bool) != true {
		t.Fatalf("SCAN TYPE string page %v/%v", data["maxKeys"], data["end"])
	}
	seen := map[string]bool{}
	for _, key := range keyLi {
		text, ok := key.(string)
		if !ok || !strings.HasPrefix(text, "adm:str:") {
			t.Fatalf("SCAN TYPE string key %T/%v", key, key)
		}
		seen[text] = true
	}
	for index := 0; index < stringKeyCnt; index++ {
		if !seen[stringKey(index)] {
			t.Fatalf("SCAN TYPE string misses %s", stringKey(index))
		}
	}
	data = respDataMap(t, services.Browser().LoadNextKeys(
		connName, dbMain, "adm:*", "hash", false), "LoadNextKeys hash")
	keyLi = data["keys"].([]any)
	if len(keyLi) != 1 || keyLi[0].(string) != "adm:hash" {
		t.Fatalf("SCAN TYPE hash %v", keyLi)
	}
	data = respDataMap(t, services.Browser().LoadNextKeys(
		connName, dbMain, "adm:hash", "hash", true), "LoadNextKeys exact")
	if keyLi = data["keys"].([]any); len(keyLi) != 1 || keyLi[0].(string) != "adm:hash" {
		t.Fatalf("exact lookup %v", keyLi)
	}
	data = respDataMap(t, services.Browser().LoadNextKeys(
		connName, dbMain, "adm:hash", "string", true), "LoadNextKeys wrong type")
	if keyLi = data["keys"].([]any); len(keyLi) != 0 || data["maxKeys"].(int64) != 0 {
		t.Fatalf("wrong-type lookup %v/%v", keyLi, data["maxKeys"])
	}
}

func dbInfoParse(t *testing.T, raw string) map[string]int64 {
	t.Helper()
	out := map[string]int64{}
	for _, part := range strings.Split(raw, ",") {
		kv := strings.SplitN(part, "=", 2)
		if len(kv) != 2 {
			t.Fatalf("keyspace field %q", part)
		}
		value, err := strconv.ParseInt(kv[1], 10, 64)
		if err != nil {
			t.Fatalf("keyspace value %q: %v", part, err)
		}
		out[kv[0]] = value
	}
	return out
}

func cleanupCheck(t *testing.T, f *fixtureState) {
	t.Helper()
	// The suite owns dedicated logical databases, so emptying them removes
	// every row it wrote without touching another suite in the shared cluster.
	respCheck(t, services.Browser().FlushDB(connName, dbMain, true), "FlushDB dbMain cleanup")
	respCheck(t, services.Browser().FlushDB(connName, dbSparse, true), "FlushDB dbSparse cleanup")
	f.cli.selectDB(t, dbMain)
	if got := f.cli.do(t, "DBSIZE").intOf(t); got != 0 {
		t.Fatalf("dbMain still holds %d keys", got)
	}
	f.cli.selectDB(t, dbSparse)
	if got := f.cli.do(t, "DBSIZE").intOf(t); got != 0 {
		t.Fatalf("dbSparse still holds %d keys", got)
	}
	f.cli.selectDB(t, dbMain)
	f.close(t)
	list := services.Connection().ListConnection()
	connLi := list.Data.(types.Connections)
	if len(connLi) != 0 {
		t.Fatalf("profile still present after DeleteConnection: %v", connLi)
	}
}
