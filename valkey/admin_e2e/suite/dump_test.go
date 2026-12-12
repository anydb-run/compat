// DUMP/RESTORE, RENAME, sparse logical databases, FLUSHDB ASYNC and the real
// INFO memory/cpu counters.

package admin_e2e

import (
	"reflect"
	"strconv"
	"strings"
	"testing"

	"tinyrdm/backend/services"
)

const dumpVersion = 81

func dumpCheck(t *testing.T, f *fixtureState) {
	t.Helper()
	if missing := f.cli.do(t, "DUMP adm:missing"); len(missing.content) != 0 {
		t.Fatalf("DUMP missing %v", missing.content)
	}
	payload := []byte(f.cli.do(t, "DUMP adm:dump:src").text())
	if len(payload) <= 10 {
		t.Fatalf("DUMP payload too short: %d", len(payload))
	}
	version := int(payload[len(payload)-10]) | int(payload[len(payload)-9])<<8
	if version != dumpVersion {
		t.Fatalf("DUMP version %d, want %d", version, dumpVersion)
	}
	f.cli.doOK(t, "RESTORE adm:dump:dst 0 "+quoteBytes(payload))
	if got := f.cli.do(t, "GET adm:dump:dst").text(); got != "dump-payload-anydb" {
		t.Fatalf("restored value %q", got)
	}
	if again := []byte(f.cli.do(t, "DUMP adm:dump:dst").text()); !reflect.DeepEqual(again, payload) {
		t.Fatalf("re-dumped payload differs")
	}
	busy := f.cli.do(t, "RESTORE adm:dump:dst 0 "+quoteBytes(payload)).text()
	if !strings.Contains(busy, "BUSYKEY Target key name already exists.") {
		t.Fatalf("RESTORE busy reply %q", busy)
	}
	corrupt := append([]byte(nil), payload...)
	corrupt[len(corrupt)-1] ^= 0xff
	bad := f.cli.do(t, "RESTORE adm:dump:bad 0 "+quoteBytes(corrupt)).text()
	if !strings.Contains(bad, "DUMP payload version or checksum are wrong") {
		t.Fatalf("RESTORE corrupt reply %q", bad)
	}
	f.cli.doOK(t, "RESTORE adm:dump:ttl 5000 "+quoteBytes(payload))
	if pttl := f.cli.do(t, "PTTL adm:dump:ttl").intOf(t); pttl <= 0 || pttl > 5000 {
		t.Fatalf("restored PTTL %d", pttl)
	}
	if got := f.cli.do(t, "DEL adm:dump:dst adm:dump:ttl").intOf(t); got != 2 {
		t.Fatalf("DEL restored keys removed %d", got)
	}
}

func renameCheck(t *testing.T, f *fixtureState) {
	t.Helper()
	respCheck(t, services.Browser().RenameKey(
		connName, dbMain, stringKey(1), "adm:str:renamed"), "RenameKey")
	if got := f.cli.do(t, "EXISTS "+stringKey(1)).intOf(t); got != 0 {
		t.Fatalf("renamed source still exists")
	}
	if got := f.cli.do(t, "GET adm:str:renamed").text(); got != stringValue(1) {
		t.Fatalf("renamed value %q", got)
	}
	f.cli.doOK(t, "RENAME adm:str:renamed adm:str:final")
	if got := f.cli.do(t, "GET adm:str:final").text(); got != stringValue(1) {
		t.Fatalf("RENAME value %q", got)
	}
	reply := f.cli.do(t, "RENAME adm:missing adm:nowhere").text()
	if !strings.Contains(reply, "no such key") {
		t.Fatalf("RENAME missing reply %q", reply)
	}
}

func sparseCheck(t *testing.T, f *fixtureState) {
	t.Helper()
	mainBefore := f.cli.do(t, "DBSIZE").intOf(t)
	data := respDataMap(t, services.Browser().OpenDatabase(connName, dbSparse), "OpenDatabase sparse")
	if data["maxKeys"].(int64) != 0 {
		t.Fatalf("sparse DB size %v", data["maxKeys"])
	}
	setKey(t, f, dbSparse, "adm:sparse:key", "string", "sparse-value", 0)
	data = respDataMap(t, services.Browser().LoadNextKeys(
		connName, dbSparse, "adm:sparse:*", "", false), "LoadNextKeys sparse")
	keyLi := data["keys"].([]any)
	if len(keyLi) != 1 || keyLi[0].(string) != "adm:sparse:key" || data["maxKeys"].(int64) != 1 {
		t.Fatalf("sparse SCAN %v/%v", keyLi, data["maxKeys"])
	}
	f.cli.selectDB(t, dbSparse)
	if got := f.cli.do(t, "DBSIZE").intOf(t); got != 1 {
		t.Fatalf("sparse DBSIZE %d", got)
	}
	f.cli.selectDB(t, dbMain)
	respCheck(t, services.Browser().FlushDB(connName, dbSparse, true), "FlushDB sparse")
	f.cli.selectDB(t, dbSparse)
	if got := f.cli.do(t, "DBSIZE").intOf(t); got != 0 {
		t.Fatalf("sparse DBSIZE after FlushDB %d", got)
	}
	f.cli.doOK(t, "SET adm:sparse:again 1")
	f.cli.doOK(t, "FLUSHDB ASYNC")
	if got := f.cli.do(t, "DBSIZE").intOf(t); got != 0 {
		t.Fatalf("sparse DBSIZE after FLUSHDB ASYNC %d", got)
	}
	f.cli.selectDB(t, dbMain)
	if got := f.cli.do(t, "DBSIZE").intOf(t); got != mainBefore {
		t.Fatalf("db0 DBSIZE changed from %d to %d", mainBefore, got)
	}
}

func memoryGrowthCheck(t *testing.T, f *fixtureState) {
	t.Helper()
	before := serverUsedMemory(t, f)
	if before <= 0 {
		t.Fatalf("INFO used_memory %d", before)
	}
	big := strings.Repeat("x", 64*1024)
	f.cli.doOK(t, "SET adm:big "+big)
	after := serverUsedMemory(t, f)
	if after <= before {
		t.Fatalf("INFO used_memory did not grow: %d -> %d", before, after)
	}
	if usage := f.cli.do(t, "MEMORY USAGE adm:big").intOf(t); usage < int64(len(big)) {
		t.Fatalf("MEMORY USAGE adm:big = %d, want at least %d", usage, len(big))
	}
	info := serverInfo(t, f)
	memory := info["Memory"]
	if memory["maxmemory"] != "0" || memory["maxmemory_policy"] != "noeviction" {
		t.Fatalf("INFO memory policy %v", memory)
	}
	sys, err_sys := strconv.ParseFloat(info["CPU"]["used_cpu_sys"], 64)
	user, err_user := strconv.ParseFloat(info["CPU"]["used_cpu_user"], 64)
	if err_sys != nil || err_user != nil || sys+user <= 0 {
		t.Fatalf("INFO cpu %v", info["CPU"])
	}
	if got := f.cli.do(t, "DEL adm:big").intOf(t); got != 1 {
		t.Fatalf("DEL adm:big removed %d", got)
	}
}

func serverInfo(t *testing.T, f *fixtureState) map[string]map[string]string {
	t.Helper()
	resp := services.Browser().ServerInfo(connName)
	respCheck(t, resp, "ServerInfo")
	info, ok := resp.Data.(map[string]map[string]string)
	if !ok {
		t.Fatalf("ServerInfo data has type %T", resp.Data)
	}
	return info
}

func serverUsedMemory(t *testing.T, f *fixtureState) int64 {
	t.Helper()
	used, err := strconv.ParseInt(serverInfo(t, f)["Memory"]["used_memory"], 10, 64)
	if err != nil {
		t.Fatalf("INFO used_memory: %v", err)
	}
	return used
}
