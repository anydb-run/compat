// Key-level scenarios: TYPE, TTL/PTTL, summaries, HSCAN/SSCAN/ZSCAN,
// XLEN/XRANGE and binary key/value round trips.

package admin_e2e

import (
	"fmt"
	"reflect"
	"strings"
	"testing"

	"tinyrdm/backend/services"
	"tinyrdm/backend/types"
)

func keyTypeCheck(t *testing.T, f *fixtureState) {
	t.Helper()
	summary := keySummary(t, f, "adm:json")
	if summary.Type != "JSON" || summary.Length != 0 || summary.Size <= 0 {
		t.Fatalf("JSON summary %+v", summary)
	}
	keyType := services.Browser().GetKeyType(types.KeySummaryParam{
		Server: connName, DB: dbMain, Key: "adm:json",
	})
	respCheck(t, keyType, "GetKeyType json")
	mapped := keyType.Data.(types.KeySummary)
	if mapped.Type != "JSON" {
		t.Fatalf("Tiny RDM JSON type %q, want JSON", mapped.Type)
	}
	for _, row := range [][2]string{
		{"adm:json", "ReJSON-RL"},
		{"adm:str:00", "string"},
		{"adm:missing", "none"},
	} {
		if got := f.cli.do(t, "TYPE "+row[0]).text(); got != row[1] {
			t.Fatalf("TYPE %s = %q, want %q", row[0], got, row[1])
		}
	}
	str := keySummary(t, f, "adm:str:00")
	if str.Type != "string" || str.TTL != -1 || str.Length != int64(len(stringValue(0))) {
		t.Fatalf("string summary %+v", str)
	}
	usage := f.cli.do(t, "MEMORY USAGE adm:str:00").intOf(t)
	if str.Size != usage || usage <= int64(len(stringValue(0))) {
		t.Fatalf("summary size %d, MEMORY USAGE %d", str.Size, usage)
	}
	ttl := keySummary(t, f, "adm:ttl")
	if ttl.TTL <= 0 || ttl.TTL > ttlSeconds {
		t.Fatalf("ttl summary %+v", ttl)
	}
	if got := f.cli.do(t, "TTL adm:ttl").intOf(t); got <= 0 || got > ttlSeconds {
		t.Fatalf("TTL adm:ttl = %d", got)
	}
	if got := f.cli.do(t, "PTTL adm:ttl").intOf(t); got <= 0 || got > ttlSeconds*1000 {
		t.Fatalf("PTTL adm:ttl = %d", got)
	}
	if got := f.cli.do(t, "PTTL adm:str:00").intOf(t); got != -1 {
		t.Fatalf("PTTL persistent = %d, want -1", got)
	}
	if got := f.cli.do(t, "TTL adm:str:00").intOf(t); got != -1 {
		t.Fatalf("TTL persistent = %d, want -1", got)
	}
	if got := f.cli.do(t, "PTTL adm:missing").intOf(t); got != -2 {
		t.Fatalf("PTTL missing = %d, want -2", got)
	}
}

func keyDetailCheck(t *testing.T, f *fixtureState) {
	t.Helper()
	hash := detailOf(t, f, "adm:hash", true, "")
	hashLi, ok := hash.Value.([]types.HashEntryItem)
	if !ok || len(hashLi) != 2 {
		t.Fatalf("hash detail %T/%d", hash.Value, len(hashLi))
	}
	hashMap := map[string]string{}
	for _, item := range hashLi {
		hashMap[item.Key] = item.Value.(string)
	}
	if !reflect.DeepEqual(hashMap, map[string]string{"f1": "v1", "f2": "v2"}) {
		t.Fatalf("HSCAN fields %v", hashMap)
	}
	set := detailOf(t, f, "adm:set", true, "")
	setLi, ok := set.Value.([]types.SetEntryItem)
	if !ok || len(setLi) != 3 {
		t.Fatalf("set detail %T/%d", set.Value, len(setLi))
	}
	memberSet := map[string]bool{}
	for _, item := range setLi {
		memberSet[item.Value.(string)] = true
	}
	if !reflect.DeepEqual(memberSet, map[string]bool{"1": true, "2": true, "3": true}) {
		t.Fatalf("SSCAN members %v", memberSet)
	}
	zset := detailOf(t, f, "adm:zset", true, "")
	zsetLi, ok := zset.Value.([]types.ZSetEntryItem)
	if !ok || len(zsetLi) != 2 {
		t.Fatalf("zset detail %T/%d", zset.Value, len(zsetLi))
	}
	scoreMap := map[string]float64{}
	for _, item := range zsetLi {
		scoreMap[item.Value.(string)] = item.Score
	}
	if !reflect.DeepEqual(scoreMap, map[string]float64{"a": 1.5, "b": 2.5}) {
		t.Fatalf("ZSCAN members %v", scoreMap)
	}
	list := detailOf(t, f, "adm:list", false, "")
	listLi, ok := list.Value.([]types.ListEntryItem)
	if !ok || len(listLi) != 2 {
		t.Fatalf("list detail %T/%d", list.Value, len(listLi))
	}
	if listLi[0].Value.(string) != "y" || listLi[1].Value.(string) != "x" {
		t.Fatalf("list values %+v", listLi)
	}
	if listLi[0].Index != 0 || listLi[1].Index != 1 {
		t.Fatalf("list index %+v", listLi)
	}
	stream := detailOf(t, f, "adm:stream", true, "")
	streamLi, ok := stream.Value.([]types.StreamEntryItem)
	if !ok || len(streamLi) != 2 {
		t.Fatalf("stream detail %T/%d", stream.Value, len(streamLi))
	}
	if streamLi[0].ID != "2-0" || streamLi[1].ID != "1-0" {
		t.Fatalf("stream IDs %v/%v", streamLi[0].ID, streamLi[1].ID)
	}
	if streamLi[0].Value["name"] != "beta" || streamLi[1].Value["name"] != "alpha" {
		t.Fatalf("stream values %v", streamLi)
	}
	json := detailOf(t, f, "adm:json", true, "")
	if json.KeyType != "JSON" {
		t.Fatalf("JSON detail type %q", json.KeyType)
	}
	jsonText, ok := json.Value.(string)
	if !ok || !strings.Contains(jsonText, "anydb") || !strings.Contains(jsonText, "9") {
		t.Fatalf("JSON detail value %T/%v", json.Value, json.Value)
	}
	if got := keySummary(t, f, "adm:stream").Length; got != 2 {
		t.Fatalf("XLEN summary %d", got)
	}
	if got := f.cli.do(t, "XLEN adm:stream").intOf(t); got != 2 {
		t.Fatalf("XLEN = %d", got)
	}
	rangeText := f.cli.do(t, "XRANGE adm:stream - +").text()
	for _, token := range []string{`"1-0"`, `"name"`, `"alpha"`, `"2-0"`, `"beta"`} {
		if !strings.Contains(rangeText, token) {
			t.Fatalf("XRANGE misses %s: %s", token, rangeText)
		}
	}
}

// binaryCheck proves binary keys and values survive both service paths.
func binaryCheck(t *testing.T, f *fixtureState) {
	t.Helper()
	resp := services.Browser().SetKeyValue(types.SetKeyParam{
		Server:  connName,
		DB:      dbMain,
		Key:     intLi(binKey),
		KeyType: "string",
		Value:   string(binValue),
	})
	respCheck(t, resp, "SetKeyValue binary")
	if got := f.cli.do(t, "GET "+quoteBytes(binKey)); !reflect.DeepEqual([]byte(got.text()), binValue) {
		t.Fatalf("CLI GET binary value %v", []byte(got.text()))
	}
	cliKey := []byte{'a', 'd', 'm', ':', 'b', 'i', 'n', ':', 'c', 0x00, 0xfe}
	cliValue := []byte{0xff, 0x00, 'C', '\n', 'D'}
	f.cli.doOK(t, "SET "+quoteBytes(cliKey)+" "+quoteBytes(cliValue))
	if got := f.cli.do(t, "GET "+quoteBytes(cliKey)); !reflect.DeepEqual([]byte(got.text()), cliValue) {
		t.Fatalf("CLI binary round trip %v", []byte(got.text()))
	}
	detail := detailOfKey(t, f, intLi(cliKey), true, "")
	valueLi, ok := detail.Value.([]int)
	if !ok || !reflect.DeepEqual(valueLi, intLi(cliValue)) {
		t.Fatalf("browser binary value %T/%v", detail.Value, detail.Value)
	}
	data := respDataMap(t, services.Browser().LoadNextKeys(
		connName, dbMain, "adm:bin:*", "", false), "LoadNextKeys binary")
	keyLi := data["keys"].([]any)
	found := false
	for _, key := range keyLi {
		if encoded, ok := key.([]int); ok && reflect.DeepEqual(encoded, intLi(binKey)) {
			found = true
		}
	}
	if !found {
		t.Fatalf("SCAN missed the binary key: %v", keyLi)
	}
}

func keySummary(t *testing.T, f *fixtureState, key string) types.KeySummary {
	t.Helper()
	resp := services.Browser().GetKeySummary(types.KeySummaryParam{
		Server: connName, DB: dbMain, Key: key,
	})
	return respData(t, resp, "GetKeySummary "+key).(types.KeySummary)
}

func detailOf(t *testing.T, f *fixtureState, key string, full bool, pattern string) types.KeyDetail {
	t.Helper()
	return detailOfKey(t, f, key, full, pattern)
}

func detailOfKey(t *testing.T, f *fixtureState, key any, full bool, pattern string) types.KeyDetail {
	t.Helper()
	resp := services.Browser().GetKeyDetail(types.KeyDetailParam{
		Server:       connName,
		DB:           dbMain,
		Key:          key,
		Full:         full,
		Reset:        true,
		MatchPattern: pattern,
	})
	respCheck(t, resp, fmt.Sprintf("GetKeyDetail %v", key))
	return resp.Data.(types.KeyDetail)
}

func respData(t *testing.T, resp types.JSResp, what string) any {
	t.Helper()
	respCheck(t, resp, what)
	return resp.Data
}

func intLi(raw []byte) []int {
	out := make([]int, len(raw))
	for index, octet := range raw {
		out[index] = int(octet)
	}
	return out
}
