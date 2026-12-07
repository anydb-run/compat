package main

import "testing"

const testDBName = "miniflux_e2e"

func TestWithDatabaseDSN(t *testing.T) {
	testLi := []struct {
		name string
		dsn  string
		want string
	}{
		{
			name: "keyword replaces the existing dbname",
			dsn:  "host=127.0.0.1 port=5432 dbname=anydb sslmode=disable",
			want: "host='127.0.0.1' port='5432' dbname='miniflux_e2e' sslmode='disable'",
		},
		{
			name: "keyword appends a missing dbname",
			dsn:  "host=127.0.0.1 user=anydb",
			want: "host='127.0.0.1' user='anydb' dbname='miniflux_e2e'",
		},
		{
			name: "quoted values keep their content",
			dsn:  "password='se cret' dbname='old name' host=h",
			want: "password='se cret' dbname='miniflux_e2e' host='h'",
		},
		{
			name: "escaped quote survives a rebuild",
			dsn:  `password='it\'s' dbname=old`,
			want: `password='it\'s' dbname='miniflux_e2e'`,
		},
		{
			name: "surrounding spaces are ignored",
			dsn:  "  host=h user=u  ",
			want: "host='h' user='u' dbname='miniflux_e2e'",
		},
		{
			name: "postgres URI replaces the path",
			dsn:  "postgres://anydb:secret@127.0.0.1:5432/anydb?sslmode=disable",
			want: "postgres://anydb:secret@127.0.0.1:5432/miniflux_e2e?sslmode=disable",
		},
		{
			name: "postgresql URI without a path gains one",
			dsn:  "postgresql://host:5432",
			want: "postgresql://host:5432/miniflux_e2e",
		},
	}
	for _, test := range testLi {
		t.Run(test.name, func(t *testing.T) {
			got, err := withDatabaseDSN(test.dsn, testDBName)
			if err != nil {
				t.Fatalf("withDatabaseDSN(%q): %v", test.dsn, err)
			}
			if got != test.want {
				t.Fatalf("withDatabaseDSN(%q) = %q, want %q", test.dsn, got, test.want)
			}
		})
	}
}

func TestWithDatabaseDSNError(t *testing.T) {
	for _, dsn := range []string{
		"postgres://user:%zz@host/db",
		"host",
		"password='unterminated",
	} {
		if _, err := withDatabaseDSN(dsn, testDBName); err == nil {
			t.Fatalf("withDatabaseDSN(%q) returned no error", dsn)
		}
	}
}
