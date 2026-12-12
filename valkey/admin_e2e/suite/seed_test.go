// Deterministic data set shared by every scenario.
//
// The suite keeps the working set tiny so a scan or a container read never
// materialises a large database, while still covering every container type
// Tiny RDM renders.

package admin_e2e

import (
	"fmt"
	"testing"

	"tinyrdm/backend/services"
	"tinyrdm/backend/types"
)

const (
	stringKeyCnt = 20
	ttlSeconds   = 120
)

var (
	// Binary octets that Tiny RDM represents as an integer array.
	binKey   = []byte{'a', 'd', 'm', ':', 'b', 'i', 'n', ':', 0x00, 0xff}
	binValue = []byte{0x00, 0x01, 0xff, 0xfe, 'A', 'B'}
)

func stringKey(index int) string { return fmt.Sprintf("adm:str:%02d", index) }

func stringValue(index int) string { return fmt.Sprintf("value-%02d", index) }

func seedAll(t *testing.T, f *fixtureState) {
	t.Helper()
	// The suite owns dedicated logical databases so stale rows from other
	// suites in the shared cluster can never change the exact counts.
	respCheck(t, services.Browser().FlushDB(connName, dbMain, true), "FlushDB dbMain")
	respCheck(t, services.Browser().FlushDB(connName, dbSparse, true), "FlushDB dbSparse")
	f.cli.selectDB(t, dbMain)
	if got := f.cli.do(t, "DBSIZE").intOf(t); got != 0 {
		t.Fatalf("dbMain is not empty after FlushDB: %d", got)
	}
	cli := f.cli
	for index := 0; index < stringKeyCnt; index++ {
		cli.doOK(t, "SET "+stringKey(index)+" "+stringValue(index))
	}
	cli.doOK(t, "SET adm:int 12345")
	cli.doOK(t, "SET adm:ttl ttl-value EX 120")
	cli.doOK(t, "SET adm:dump:src dump-payload-anydb")
	// The list is pushed head-first, which is exactly what Tiny RDM shows.
	setKey(t, f, dbMain, "adm:list", "list", []any{"x", "y"}, 0)
	setKey(t, f, dbMain, "adm:hash", "hash", []any{"f1", "v1", "f2", "v2"}, 0)
	setKey(t, f, dbMain, "adm:set", "set", []any{"1", "2", "3"}, 0)
	setKey(t, f, dbMain, "adm:zset", "zset", []any{"a", "1.5", "b", "2.5"}, 0)
	setKey(t, f, dbMain, "adm:stream", "stream", []any{"1-0", "name", "alpha"}, 0)
	setKey(t, f, dbMain, "adm:stream", "stream", []any{"2-0", "name", "beta"}, 0)
	// Tiny RDM writes JSON with the legacy "." path, while the server accepts
	// the documented "$" root, so the fixture seeds the value through the CLI.
	cli.doOK(t, `JSON.SET adm:json $ '{"name":"anydb","version":9,"nested":{"ok":true}}'`)
	setKey(t, f, dbMain, "adm:bin:browser", "string", string(binValue), 0)
}

func setKey(t *testing.T, f *fixtureState, db int, key, keyType string, value any, ttl int64) {
	t.Helper()
	resp := services.Browser().SetKeyValue(types.SetKeyParam{
		Server:  connName,
		DB:      db,
		Key:     key,
		KeyType: keyType,
		Value:   value,
		TTL:     ttl,
	})
	respCheck(t, resp, "SetKeyValue "+key)
}
