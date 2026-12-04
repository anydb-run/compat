"""Representative psycopg 3 wire suite against a live anydbd.

Every case opens its own connection, cleans the tables it creates and asserts
only observable wire behaviour: extended-query flow, pipeline mode, COPY in
both directions, LISTEN/NOTIFY, cancel requests and binary OID round-trips.
"""

import datetime
import decimal
import os
import threading
import time
import traceback
import uuid

import psycopg
from psycopg.types.json import Jsonb

DSN = os.environ.get(
    "ANYDB_DSN",
    "host=127.0.0.1 port=5432 user=anydb password=secret dbname=anydb",
)
APP_NAME = "anydb-psycopg-suite"
PREFIX = "psycopg_wire_" + str(os.getpid())
CASE_LI = []


def case(fn):
    CASE_LI.append(fn)
    return fn


def connect(**kw):
    return psycopg.connect(DSN, application_name=APP_NAME, **kw)


def dsn_with_app():
    sep = "" if DSN.rstrip().endswith(" ") else " "
    return DSN + sep + "application_name=" + APP_NAME


def table(suffix):
    return PREFIX + "_" + suffix


def drop(conn, name):
    conn.execute('drop table if exists "' + name + '"')


def cleanup(conn, name):
    try:
        conn.rollback()
    except psycopg.Error:
        pass
    drop(conn, name)


@case
def handshake_parameter_status():
    with psycopg.connect(dsn_with_app(), autocommit=True) as conn:
        info = conn.info
        assert info.server_version >= 190000, info.server_version
        assert info.backend_pid > 0
        assert info.backend_pid == conn.pgconn.backend_pid
        expected = {
            "server_version": "19.0",
            "server_version_num": "190000",
            "server_encoding": "UTF8",
            "client_encoding": "UTF8",
            "application_name": APP_NAME,
            "DateStyle": "ISO, MDY",
            "TimeZone": "UTC",
            "integer_datetimes": "on",
            "standard_conforming_strings": "on",
            "default_transaction_read_only": "off",
            "in_hot_standby": "off",
            "IntervalStyle": "postgres",
            "is_superuser": "on",
            "scram_iterations": "4096",
            "session_authorization": "anydb",
        }
        for key, want in expected.items():
            got = info.parameter_status(key)
            assert got == want, (key, got, want)


@case
def extended_query_and_describe():
    with connect() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "select %s::int2 as i2, %s::int4 as i4, %s::int8 as i8,"
                " %s::float4 as f4, %s::float8 as f8, %s::bool as b,"
                " %s::text as t, %s::bytea as by, %s::numeric as n",
                (1, 2, 3, 1.5, 2.5, True, "abc", b"\x00\x01", "12.34"),
            )
            assert cur.fetchone() == (
                1,
                2,
                3,
                1.5,
                2.5,
                True,
                "abc",
                b"\x00\x01",
                decimal.Decimal("12.34"),
            )
            assert [col.name for col in cur.description] == [
                "i2",
                "i4",
                "i8",
                "f4",
                "f8",
                "b",
                "t",
                "by",
                "n",
            ]
            assert [col.type_code for col in cur.description] == [
                21,
                23,
                20,
                700,
                701,
                16,
                25,
                17,
                1700,
            ]
            assert cur.statusmessage == "SELECT 1"
            cur.execute("select %s as v", ("raw",))
            assert cur.fetchone() == ("raw",)
            assert cur.description[0].type_code == 25
            for _ in range(2):
                cur.execute("select %s::int + 1 as v", (41,), prepare=True)
                assert cur.fetchone() == (42,)
                assert cur.statusmessage == "SELECT 1"


@case
def pipeline_mode():
    with connect() as conn:
        with conn.pipeline() as pipe:
            first = conn.cursor()
            second = conn.cursor()
            first.execute("select %s::int as v", (1,))
            second.execute("select %s::int as v", (2,))
            assert len(pipe.result_queue) == 2
            assert first.fetchone() == (1,)
            assert second.fetchone() == (2,)
        assert conn.execute("select 3").fetchone() == (3,)
        with conn.pipeline() as pipe:
            cur = conn.execute("select 4 as v")
            assert cur.statusmessage is None
            pipe.sync()
            assert cur.statusmessage == "SELECT 1"
        rows = conn.execute("select %s::int as v", (5,)).fetchone()
        assert rows == (5,)


@case
def copy_round_trip():
    name = table("copy")
    with connect() as conn:
        drop(conn, name)
        conn.execute('create table "' + name + '" (id int, txt text)')
        try:
            with conn.cursor() as cur:
                with cur.copy('copy "' + name + '" from stdin') as cp:
                    cp.write_row((1, "a\tb"))
                    cp.write_row((2, None))
                    cp.write_row((3, "\\N"))
                assert cur.rowcount == 3
            rows = conn.execute(
                'select id, txt from "' + name + '" order by id'
            ).fetchall()
            assert rows == [(1, "a\tb"), (2, None), (3, "\\N")], rows

            conn.execute('truncate "' + name + '"')
            with conn.cursor(binary=True) as cur:
                with cur.copy(
                    'copy "' + name + '" from stdin (format binary)'
                ) as cp:
                    cp.set_types(["int4", "text"])
                    cp.write_row((10, "x"))
                    cp.write_row((11, None))
            assert conn.execute(
                'select id, txt from "' + name + '" order by id'
            ).fetchall() == [(10, "x"), (11, None)]

            with conn.cursor() as cur:
                with cur.copy('copy "' + name + '" to stdout') as cp:
                    text_out = b"".join(bytes(chunk) for chunk in cp)
                with cur.copy(
                    'copy "' + name + '" to stdout (format binary)'
                ) as cp:
                    binary_out = b"".join(bytes(chunk) for chunk in cp)
            assert text_out == b"10\tx\n11\t\\N\n", text_out
            assert binary_out.startswith(b"PGCOPY\n\xff\r\n\0")
            assert binary_out.endswith(b"\xff\xff")

            with conn.cursor() as cur:
                with cur.copy(
                    "copy (select 10::int4, 'hello'::text) to stdout"
                ) as cp:
                    cp.set_types(["int4", "text"])
                    assert list(cp.rows()) == [(10, "hello")]
        finally:
            cleanup(conn, name)


@case
def copy_column_list():
    name = table("copy_col")
    with connect() as conn:
        drop(conn, name)
        conn.execute('create table "' + name + '" (id int, a int, b text)')
        try:
            with conn.cursor() as cur:
                with cur.copy('copy "' + name + '" (a, b) from stdin') as cp:
                    cp.write_row((5, "five"))
            assert conn.execute(
                'select id, a, b from "' + name + '"'
            ).fetchall() == [(None, 5, "five")]
        finally:
            cleanup(conn, name)


@case
def listen_notify():
    first = connect(autocommit=True)
    second = connect(autocommit=True)
    try:
        first.execute("listen psycopg_wire_channel")
        second.execute("notify psycopg_wire_channel, 'one'")
        second.execute(
            "select pg_notify('psycopg_wire_channel', %s)", ("two",)
        )
        got = [
            (item.channel, item.payload, item.pid)
            for item in first.notifies(timeout=2.0, stop_after=2)
        ]
        assert got == [
            ("psycopg_wire_channel", "one", second.info.backend_pid),
            ("psycopg_wire_channel", "two", second.info.backend_pid),
        ], got

        second.execute("begin")
        second.execute("notify psycopg_wire_channel, 'three'")
        assert list(first.notifies(timeout=0.2)) == []
        second.commit()
        assert [
            item.payload
            for item in first.notifies(timeout=1.0, stop_after=1)
        ] == ["three"]

        second.execute("begin")
        second.execute("notify psycopg_wire_channel, 'rolled-back'")
        second.rollback()
        assert list(first.notifies(timeout=0.3)) == []

        # PostgreSQL delivers a notification to the issuing backend too.
        self_pid = first.execute("select pg_backend_pid()").fetchone()[0]
        assert self_pid == first.info.backend_pid
        first.execute(
            "select pg_notify('psycopg_wire_channel', %s)", ("self",)
        )
        assert [
            (item.channel, item.payload, item.pid)
            for item in first.notifies(timeout=1.0, stop_after=1)
        ] == [("psycopg_wire_channel", "self", self_pid)]

        first.execute("unlisten psycopg_wire_channel")
        second.execute("notify psycopg_wire_channel, 'ignored'")
        assert list(first.notifies(timeout=0.3)) == []
    finally:
        first.close()
        second.close()


@case
def cancel_request():
    with connect() as conn:
        errors = []

        def canceller():
            time.sleep(0.3)
            conn.cancel()

        worker = threading.Thread(target=canceller)
        started = time.time()
        worker.start()
        try:
            conn.execute("select pg_sleep(5)")
            raise AssertionError("pg_sleep was not cancelled")
        except psycopg.errors.QueryCanceled as err:
            assert "cancel" in str(err).lower()
        worker.join(2)
        elapsed = time.time() - started
        assert not worker.is_alive()
        assert elapsed < 3.0, elapsed
        conn.rollback()
        assert conn.execute("select 42").fetchone() == (42,)


@case
def binary_oid_round_trip():
    with connect() as conn:
        with conn.cursor(binary=True) as cur:
            cur.execute(
                "select %s::int2 as i2, %s::int4 as i4, %s::int8 as i8,"
                " %s::float4 as f4, %s::float8 as f8, %s::bool as b,"
                " %s::text as t, %s::bytea as by, %s::numeric as n,"
                " %s::date as d, %s::time as tm, %s::timestamp as ts,"
                " %s::timestamptz as tz, %s::interval as iv,"
                " %s::uuid as u, %s::jsonb as j",
                (
                    1,
                    2,
                    3,
                    1.5,
                    2.5,
                    True,
                    "abc",
                    b"\x00\x01",
                    decimal.Decimal("12.34"),
                    datetime.date(2020, 1, 2),
                    datetime.time(3, 4, 5),
                    datetime.datetime(2020, 1, 2, 3, 4, 5),
                    datetime.datetime(
                        2020, 1, 2, 3, 4, 5, tzinfo=datetime.timezone.utc
                    ),
                    datetime.timedelta(days=1, seconds=7200),
                    uuid.UUID("0f8fad5b-d9cb-469f-a165-70867728950e"),
                    Jsonb({"a": 1}),
                ),
            )
            assert cur.fetchone() == (
                1,
                2,
                3,
                1.5,
                2.5,
                True,
                "abc",
                b"\x00\x01",
                decimal.Decimal("12.34"),
                datetime.date(2020, 1, 2),
                datetime.time(3, 4, 5),
                datetime.datetime(2020, 1, 2, 3, 4, 5),
                datetime.datetime(
                    2020, 1, 2, 3, 4, 5, tzinfo=datetime.timezone.utc
                ),
                datetime.timedelta(days=1, seconds=7200),
                uuid.UUID("0f8fad5b-d9cb-469f-a165-70867728950e"),
                {"a": 1},
            )
            assert [col.type_code for col in cur.description] == [
                21,
                23,
                20,
                700,
                701,
                16,
                25,
                17,
                1700,
                1082,
                1083,
                1114,
                1184,
                1186,
                2950,
                3802,
            ]


@case
def diagnostic_fields():
    name = table("diag")
    with connect(autocommit=True) as conn:
        drop(conn, name)
        conn.execute(
            'create table "'
            + name
            + '" (id int, v int, w int not null,'
            " constraint psycopg_wire_pk primary key (id),"
            " constraint psycopg_wire_uniq unique (v),"
            " constraint psycopg_wire_check check (v > 0))"
        )
        try:
            conn.execute(
                'insert into "' + name + '" values (1, 2, 3)'
            )
            cases = [
                (
                    'insert into "' + name + '" values (2, 2, 3)',
                    "23505",
                    name,
                    None,
                    "psycopg_wire_uniq",
                ),
                (
                    'insert into "' + name + '" values (2, -1, 3)',
                    "23514",
                    name,
                    None,
                    "psycopg_wire_check",
                ),
                (
                    'insert into "' + name + '" (id, v) values (3, 1)',
                    "23502",
                    name,
                    "w",
                    None,
                ),
                (
                    'select * from "'
                    + table("missing")
                    + '"',
                    "42P01",
                    table("missing"),
                    None,
                    None,
                ),
            ]
            for sql, sqlstate, table_name, column_name, constraint_name in cases:
                try:
                    conn.execute(sql)
                    raise AssertionError("expected " + sqlstate)
                except psycopg.errors.Error as err:
                    diag = err.diag
                    got = (
                        diag.sqlstate,
                        diag.table_name,
                        diag.column_name,
                        diag.constraint_name,
                    )
                    want = (sqlstate, table_name, column_name, constraint_name)
                    assert got == want, (sql, got, want)
            try:
                conn.execute("select 1 +")
                raise AssertionError("expected syntax error")
            except psycopg.errors.SyntaxError as err:
                assert err.diag.statement_position == "11", (
                    err.diag.statement_position
                )
        finally:
            cleanup(conn, name)


def main():
    failed = []
    for fn in CASE_LI:
        try:
            fn()
            print("PASS " + fn.__name__, flush=True)
        except Exception as err:  # noqa: BLE001 - report every case
            failed.append(fn.__name__)
            print("FAIL " + fn.__name__ + ": " + str(err), flush=True)
            traceback.print_exc()
    print(
        "SUMMARY %d passed, %d failed" % (len(CASE_LI) - len(failed), len(failed)),
        flush=True,
    )
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
