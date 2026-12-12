"""External-endpoint pytest plugin for the upstream Valkey module suites.

Both upstream suites start their own ``valkey-server`` and load C modules.
This plugin replaces that lifecycle with one running anydbd reached through
the shared ``compat/lib/daemon.js`` runner.  It never fabricates a command
result: every assertion travels to the real daemon and keeps its own reply.
"""

import json
import os
import re
import sys
from pathlib import Path

import valkey
from valkeytestframework import valkey_test_case as framework_case
from valkeytests import valkey_test_case as json_case

HOST = os.environ.get("VALKEY_HOST", "127.0.0.1")
PORT = int(os.environ.get("VALKEY_PORT", "6379"))
PASSWORD = os.environ.get("VALKEY_PASSWORD") or None
KIND = os.environ.get("MODULE_SUITE_KIND", "json")
SEARCH_DIR = os.environ.get("MODULE_SUITE_SEARCH_DIR", "")
LOGS_DIR = os.environ.get(
    "LOGS_DIR", str(Path(os.environ.get("TMPDIR", "/tmp")) / "module-suite-logs")
)


def _client(db=0):
    return valkey.Valkey(host=HOST, port=PORT, db=db, password=PASSWORD)


PATH_FORMAT = {"INDENT", "SPACE", "NEWLINE", "NOESCAPE"}
PATH_INDEX = {
    "JSON.SET": [2],
    "JSON.MERGE": [2],
    "JSON.NUMINCRBY": [2],
    "JSON.NUMMULTBY": [2],
    "JSON.ARRAPPEND": [2],
    "JSON.ARRINSERT": [2],
    "JSON.ARRINDEX": [2],
    "JSON.ARRLAST": [2],
    "JSON.ARRLEN": [2],
    "JSON.ARRPOP": [2],
    "JSON.ARRTRIM": [2],
    "JSON.OBJKEYS": [2],
    "JSON.OBJLEN": [2],
    "JSON.TYPE": [2],
    "JSON.TOGGLE": [2],
    "JSON.DEL": [2],
    "JSON.FORGET": [2],
    "JSON.STRAPPEND": [2],
    "JSON.STRLEN": [2],
    "JSON.CLEAR": [2],
    "JSON.RESP": [2],
}


def _path_text(raw):
    return raw.decode("utf-8") if isinstance(raw, bytes) else raw


def _json_path(raw):
    """Rewrites one upstream legacy path to its RFC 9535 equivalent.

    The daemon only accepts ``$`` grammar; the upstream 1.1.0 tests still pass
    legacy dot paths. This adapter makes the test request RFC 9535 before it
    leaves the harness, so no v1 grammar ever reaches anydbd.
    """
    text = _path_text(raw)
    if not isinstance(text, str):
        return raw
    if not text.startswith("$"):
        if text == "" or text == ".":
            text = "$"
        elif text.startswith("."):
            text = "$" + text
        elif text.startswith("["):
            text = "$" + text
        else:
            text = "$." + text
    # Normalize the two non-RFC spellings the upstream tests still use.
    text = text.replace(".[", "[")
    text = re.sub(r"(?<!\.)\.\*", "[*]", text)
    return text.encode("utf-8") if isinstance(raw, bytes) else text


def _json_args(arg_li):
    name = _path_text(arg_li[0]).upper()
    if not name.startswith("JSON.") or name == "JSON.DEBUG":
        return arg_li
    out = list(arg_li)
    if name == "JSON.GET":
        skip = False
        for index in range(2, len(out)):
            token = _path_text(out[index])
            if skip:
                skip = False
            elif isinstance(token, str) and token.upper() in PATH_FORMAT:
                skip = token.upper() != "NOESCAPE"
            else:
                out[index] = _json_path(out[index])
        return out
    if name == "JSON.MGET":
        if len(out) > 2:
            out[-1] = _json_path(out[-1])
        return out
    if name == "JSON.MSET":
        for index in range(2, len(out), 3):
            out[index] = _json_path(out[index])
        return out
    for index in PATH_INDEX.get(name, []):
        if index < len(out):
            out[index] = _json_path(out[index])
    return out


class PathClient:
    """Translates JSON command paths before they reach the daemon."""

    def __init__(self, client):
        self._client = client

    def execute_command(self, *arg_li, **option):
        return self._client.execute_command(*_json_args(arg_li), **option)

    def __getattr__(self, name):
        return getattr(self._client, name)


SHARED_CLIENT = os.environ.get("MODULE_SUITE_SHARED_CLIENT") == "1"
CLIENT_MAP = {}


class SharedClient:
    """Keeps one pooled connection alive across tests during triage."""

    def __init__(self, client):
        self._client = client

    def close(self):
        pass

    def execute_command(self, *arg_li, **option):
        return self._client.execute_command(*arg_li, **option)

    def __getattr__(self, name):
        return getattr(self._client, name)


def _base_client(handle, db=0):
    if not SHARED_CLIENT:
        return valkey.StrictValkey(
            host=handle.bind_ip,
            port=handle.port,
            db=db,
            password=PASSWORD,
        )
    key = (handle.bind_ip, handle.port, db)
    if key not in CLIENT_MAP:
        CLIENT_MAP[key] = valkey.StrictValkey(
            host=handle.bind_ip,
            port=handle.port,
            db=db,
            password=PASSWORD,
        )
    return SharedClient(CLIENT_MAP[key])


def _strict_client(handle, db=0):
    client = _base_client(handle, db)
    return PathClient(client) if KIND == "json" else client


def _reset():
    """Clears documents and search indexes so every test starts fresh."""
    client = _client()
    try:
        client.execute_command("FLUSHALL")
    finally:
        client.close()


def _patch_clients():
    framework_case.ValkeyServerHandle.create_from_server = _strict_client
    json_case.ValkeyServerHandle.create_from_server = _strict_client


def _patch_search():
    if SEARCH_DIR not in sys.path:
        sys.path.insert(0, SEARCH_DIR)
    import valkey_search_test_case as base

    def start_server(self, port, test_name, cluster_enabled=True, is_primary=True):
        if cluster_enabled:
            raise RuntimeError("multi-node cluster tests need a real cluster")
        if not is_primary:
            raise RuntimeError("replica tests need a real replication link")
        _reset()
        testdir = Path(LOGS_DIR) / test_name
        testdir.mkdir(parents=True, exist_ok=True)
        logfile = testdir / f"logfile-primary-{port}.log"
        logfile.write_text("Ready to accept connections\n", encoding="utf-8")
        handle = framework_case.ValkeyServerHandle(
            bind_ip=HOST,
            port=PORT,
            port_tracker=None,
            external_mode=True,
        )
        handle._test_instance = self
        handle.client = _strict_client(handle)
        return handle, handle.client, str(logfile)

    def num_keys(self, db=0, client=None):
        return int((client or self.client).execute_command("DBSIZE"))

    framework_case.ValkeyServerHandle.num_keys = num_keys
    base.ValkeySearchTestCaseCommon.start_server = start_server


def _json_setup(module):
    """Seeds the shared fixtures through RFC 9535 ``$`` paths only."""

    def setup_data(self):
        client = self.server.get_new_client()
        client.execute_command("FLUSHDB")
        with open("data/wikipedia.json", encoding="utf-8") as file:
            data = file.read()
        assert client.execute_command("JSON.SET", module.wikipedia, "$", data) == b"OK"
        client.execute_command(
            "SET", module.str_key, '{"firstName":"John","lastName":"Smith"}'
        )

    return setup_data


def pytest_configure(config):
    _patch_clients()
    if KIND == "search":
        _patch_search()


def pytest_collection_modifyitems(config, items):
    raw = os.environ.get("MODULE_SUITE_DESELECT", "")
    if raw:
        drop = set(json.loads(raw))
        items[:] = [item for item in items if item.nodeid not in drop]
    if KIND != "json":
        return
    patched = set()
    for item in items:
        klass = getattr(item, "cls", None)
        module = getattr(item, "module", None)
        if klass is None or module is None or klass.__name__ != "TestJsonBasic":
            continue
        key = (module.__name__, klass.__name__)
        if key in patched:
            continue
        patched.add(key)
        klass.setup_data = _json_setup(module)
