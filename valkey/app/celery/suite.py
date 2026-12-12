"""Headless Celery 5.7 end-to-end suite against a live anydbd Valkey listener.

The suite drives the upstream checkout through its public Celery, kombu and
redis-py interfaces: a real worker consumes task messages, the Redis result
backend stores group/chain/chord state, and the raw transport cases exercise
LPUSH/BRPOP, PUBLISH/PSUBSCRIBE and the unacked hash/zset recovery path. Every
connection is a real Redis protocol connection; nothing is mocked.
"""

import os
import socket
import subprocess
import sys
import tempfile
import time
import traceback
from urllib.parse import unquote, urlsplit

import redis
from celery import Celery, chain, chord, group, states
from kombu import Connection, Consumer, Exchange, Producer, Queue

BROKER = os.environ["ANYDB_CELERY_BROKER"]
BACKEND = os.environ["ANYDB_CELERY_BACKEND"]
REF_DIR = os.environ["ANYDB_CELERY_REF_DIR"]
TIMEOUT = int(os.environ.get("ANYDB_CELERY_TIMEOUT", "180"))
BROKER_URL = urlsplit(BROKER)
HOST = BROKER_URL.hostname
PORT = BROKER_URL.port
PASSWORD = unquote(BROKER_URL.password or "")
DB = int(BROKER_URL.path.lstrip("/") or 0)
PID = os.getpid()
# The worker subprocess imports this module again with a different pid, so the
# queue identity is inherited from the runner instead of being recomputed.
QUEUE = os.environ.get("ANYDB_CELERY_QUEUE", "celery-e2e-" + str(PID) + "-worker")
PREFIX = QUEUE.rsplit("-worker", 1)[0]


def redis_client(db=DB):
    return redis.Redis(
        host=HOST,
        port=PORT,
        password=PASSWORD,
        db=db,
        socket_timeout=30,
        decode_responses=False,
    )


def message_wait(pubsub, count=1, timeout=TIMEOUT):
    got_li = []
    deadline = time.time() + timeout
    while len(got_li) < count and time.time() < deadline:
        item = pubsub.get_message(timeout=min(1.0, timeout))
        if item is not None and item["type"] == "message":
            got_li.append(item)
    assert len(got_li) == count, got_li
    return got_li


app = Celery("anydb_celery_e2e", broker=BROKER, backend=BACKEND)
app.conf.update(
    task_serializer="json",
    result_serializer="json",
    accept_content=["json"],
    result_expires=30,
    result_chord_retry_interval=0.2,
    result_chord_join_timeout=10,
    worker_prefetch_multiplier=1,
    task_acks_late=True,
    task_default_queue=QUEUE,
    task_default_exchange=QUEUE,
    task_default_routing_key=QUEUE,
    broker_connection_retry_on_startup=True,
    broker_transport_options={"visibility_timeout": 10},
)


@app.task(name="anydb_celery_e2e.add")
def add(left, right):
    return left + right


@app.task(name="anydb_celery_e2e.binary")
def binary_echo(raw):
    return b"\x00" + bytes(reversed(raw)) + b"\xff"


@app.task(name="anydb_celery_e2e.chord_body")
def chord_body(result_li):
    return sum(result_li)


def task_id():
    return PREFIX + "-" + str(time.time_ns())


def raw_queue(suffix):
    return Queue(
        PREFIX + "-" + suffix,
        exchange=Exchange("", type="direct"),
        routing_key=PREFIX + "-" + suffix,
    )


def key_cleanup():
    client = redis_client()
    seen = set()
    for pattern in (PREFIX + "*", "celery-task-meta-" + PREFIX + "*"):
        for key in client.scan_iter(match=pattern, count=256):
            seen.add(key)
    if seen:
        client.unlink(*seen)


def worker_start():
    log_path = os.path.join(tempfile.gettempdir(), PREFIX + "-worker.log")
    log = open(log_path, "w")
    argv = [
        sys.executable,
        "-m",
        "celery",
        "-A",
        "suite:app",
        "worker",
        "--pool=solo",
        "--concurrency=1",
        "--loglevel=WARNING",
        "--without-gossip",
        "--without-mingle",
        "--without-heartbeat",
        "-Q",
        QUEUE,
    ]
    env = dict(os.environ, ANYDB_CELERY_QUEUE=QUEUE)
    proc = subprocess.Popen(
        argv,
        cwd=os.path.dirname(os.path.abspath(__file__)),
        env=env,
        stdout=log,
        stderr=subprocess.STDOUT,
    )
    return proc, log, log_path


def worker_stop(proc, log, log_path):
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=10)
    log.close()
    if proc.returncode not in (0, 143, -15):
        text = open(log_path, encoding="utf-8", errors="replace").read()
        raise AssertionError("worker exited with " + str(proc.returncode) + ":\n" + text[-4000:])


def upstream_checkout_is_the_imported_release():
    import celery

    assert celery.__file__.startswith(REF_DIR), celery.__file__
    assert celery.__version__ == "5.7.0", celery.__version__
    assert celery.__file__.endswith(os.path.join("celery", "__init__.py"))


def task_round_trip_and_binary_payload():
    result = add.delay(2, 3)
    assert result.get(timeout=TIMEOUT) == 5
    assert result.state == states.SUCCESS
    raw = b"\x00\x01\xfe\xff"
    echoed = binary_echo.delay(raw).get(timeout=TIMEOUT)
    assert echoed == b"\x00" + bytes(reversed(raw)) + b"\xff", echoed
    # The result consumer subscribes while waiting, then drops the channel.
    assert result.get(timeout=TIMEOUT) == 5


def canvas_group_chain_and_chord():
    grouped = group(add.s(1, 1), add.s(2, 2)).apply_async()
    assert grouped.get(timeout=TIMEOUT) == [2, 4]
    chained = chain(add.s(1, 2), add.s(10)).apply_async()
    assert chained.get(timeout=TIMEOUT) == 13
    chained_result = chord([add.s(1, 1), add.s(2, 2)])(chord_body.s())
    assert chained_result.get(timeout=TIMEOUT) == 6


def result_backend_setex_ttl_and_publish():
    client = redis_client()
    backend = app.backend
    key = PREFIX + "-backend"
    pubsub = client.pubsub()
    pubsub.subscribe(key)
    assert pubsub.get_message(timeout=TIMEOUT)["type"] == "subscribe"
    backend.set(key, b"\x00backend\xff", expires=30)
    ttl = client.ttl(key)
    assert 0 < ttl <= 30, ttl
    assert backend.get(key) == b"\x00backend\xff"
    message = message_wait(pubsub)[0]
    assert message["channel"] == key.encode(), message
    assert message["data"] == b"\x00backend\xff", message
    pubsub.unsubscribe(key)
    pubsub.close()
    backend.delete(key)
    assert backend.get(key) is None
    assert client.set(key, b"unlink") is True
    assert client.unlink(key) == 1
    assert client.exists(key) == 0


def backend_result_meta_uses_ttl():
    client = redis_client()
    task_id_text = task_id()
    app.backend.store_result(task_id_text, {"ok": True}, states.SUCCESS)
    stored = app.AsyncResult(task_id_text).get(timeout=TIMEOUT)
    assert stored == {"ok": True}, stored
    ttl = client.ttl(app.backend.get_key_for_task(task_id_text))
    assert 0 < ttl <= 30, ttl


def watch_multi_exec_commits_and_aborts():
    watcher = redis_client()
    writer = redis_client()
    key = PREFIX + "-watch"
    writer.set(key, b"initial")
    pipe = watcher.pipeline(transaction=True)
    pipe.watch(key)
    writer.set(key, b"remote")
    pipe.multi()
    pipe.set(key, b"local")
    try:
        pipe.execute()
        raise AssertionError("WATCH must abort the transaction")
    except redis.WatchError:
        pass
    assert watcher.get(key) == b"remote"

    pipe = watcher.pipeline(transaction=True)
    pipe.watch(key)
    pipe.multi()
    pipe.set(key, b"committed")
    pipe.get(key)
    assert pipe.execute() == [True, b"committed"]
    assert watcher.get(key) == b"committed"


def list_commands_lpush_brpop_and_rpoplpush():
    client = redis_client()
    src = PREFIX + "-list-src"
    dst = PREFIX + "-list-dst"
    client.delete(src, dst)
    assert client.lpush(src, b"a", b"b") == 2
    assert client.rpoplpush(src, dst) == b"a"
    assert client.lrange(dst, 0, -1) == [b"a"]
    assert client.brpop(src, timeout=1) == (src.encode(), b"b")
    assert client.lpush(src, b"c", b"d") == 2
    assert client.blmove(src, dst, 1, "LEFT", "RIGHT") == b"d"
    assert client.lrange(dst, 0, -1) == [b"a", b"d"]
    client.delete(src, dst)


def kombu_transport_lpush_brpop():
    queue = raw_queue("raw-brpop")
    consumer_conn = Connection(BROKER)
    producer_conn = Connection(BROKER)
    received_li = []

    def on_message(body, message):
        received_li.append((body, message.delivery_info["routing_key"]))
        message.ack()

    consumer = Consumer(
        consumer_conn.channel(),
        queues=[queue],
        callbacks=[on_message],
        accept=["json"],
    )
    consumer.consume()
    try:
        # The consumer is blocked in BRPOP before the message exists.
        time.sleep(0.2)
        Producer(
            producer_conn.channel(),
            exchange=queue.exchange,
            routing_key=queue.routing_key,
        ).publish({"value": 7}, serializer="json", declare=[queue])
        consumer_conn.drain_events(timeout=TIMEOUT)
        assert received_li == [({"value": 7}, queue.name)], received_li
    finally:
        consumer.cancel()
        consumer_conn.close()
        producer_conn.close()


def kombu_unacked_hash_and_zset_restore():
    queue = raw_queue("raw-unacked")
    conn = Connection(BROKER)
    channel = conn.channel()
    try:
        Producer(
            channel, exchange=queue.exchange, routing_key=queue.routing_key
        ).publish({"value": 11}, serializer="json", declare=[queue])
        message = channel.basic_get(queue.name)
        assert message is not None
        tag = message.delivery_tag
        channel.qos.append(message, tag)
        client = redis_client()
        assert client.zscore(channel.unacked_index_key, tag) is not None
        assert client.hexists(channel.unacked_key, tag)
        channel.qos.restore_by_tag(tag, leftmost=True)
        assert client.zscore(channel.unacked_index_key, tag) is None
        assert not client.hexists(channel.unacked_key, tag)
        restored = channel.basic_get(queue.name)
        assert restored is not None and restored.decode() == {"value": 11}
        restored.ack()
    finally:
        conn.close()


def kombu_unacked_visibility_restore():
    queue = raw_queue("raw-visible")
    conn = Connection(BROKER)
    channel = conn.channel()
    channel.visibility_timeout = 0
    try:
        Producer(
            channel, exchange=queue.exchange, routing_key=queue.routing_key
        ).publish({"value": 13}, serializer="json", declare=[queue])
        message = channel.basic_get(queue.name)
        assert message is not None
        tag = message.delivery_tag
        channel.qos.append(message, tag)
        channel.qos.restore_visible(num=10, interval=1)
        client = redis_client()
        assert client.zscore(channel.unacked_index_key, tag) is None
        assert not client.hexists(channel.unacked_key, tag)
        restored = channel.basic_get(queue.name)
        assert restored is not None and restored.decode() == {"value": 13}
        restored.ack()
    finally:
        conn.close()


def kombu_fanout_pubsub_fanout_and_unsubscribe():
    exchange = Exchange(PREFIX + "-fanout", type="fanout")
    queue_li = [
        Queue(PREFIX + "-fanout-a", exchange=exchange),
        Queue(PREFIX + "-fanout-b", exchange=exchange),
    ]
    conn_li = [Connection(BROKER), Connection(BROKER)]
    received_li = [[], []]
    consumer_li = []
    for index in range(2):
        def on_message(body, message, slot=index):
            received_li[slot].append(body)
            message.ack()

        consumer = Consumer(
            conn_li[index].channel(),
            queues=[queue_li[index]],
            callbacks=[on_message],
            accept=["json"],
        )
        consumer.consume()
        consumer_li.append(consumer)
    producer_conn = Connection(BROKER)
    client = redis_client()
    pattern_before = client.pubsub_numpat()
    try:
        # kombu sends PSUBSCRIBE when the event loop first polls the consumer.
        for conn in conn_li:
            try:
                conn.drain_events(timeout=0.3)
            except socket.timeout:
                pass
        assert client.pubsub_numpat() > pattern_before
        Producer(producer_conn.channel(), exchange=exchange).publish(
            {"fanout": True}, serializer="json", declare=queue_li
        )
        for index in range(2):
            conn_li[index].drain_events(timeout=TIMEOUT)
        assert received_li == [[{"fanout": True}], [{"fanout": True}]], received_li
    finally:
        for consumer in consumer_li:
            consumer.cancel()
        producer_conn.close()
        for conn in conn_li:
            conn.close()
        time.sleep(0.3)
        assert client.pubsub_numpat() == pattern_before, "fanout patterns remain"


def main():
    worker_case_li = [
        upstream_checkout_is_the_imported_release,
        task_round_trip_and_binary_payload,
        canvas_group_chain_and_chord,
        result_backend_setex_ttl_and_publish,
        backend_result_meta_uses_ttl,
        watch_multi_exec_commits_and_aborts,
        list_commands_lpush_brpop_and_rpoplpush,
    ]
    transport_case_li = [
        kombu_transport_lpush_brpop,
        kombu_unacked_hash_and_zset_restore,
        kombu_unacked_visibility_restore,
        kombu_fanout_pubsub_fanout_and_unsubscribe,
    ]
    key_cleanup()
    worker, worker_log, worker_log_path = worker_start()
    failed_li = []
    try:
        for fn in worker_case_li:
            try:
                fn()
                print("PASS " + fn.__name__, flush=True)
            except Exception as err:  # noqa: BLE001 - report every case
                failed_li.append(fn.__name__)
                print("FAIL " + fn.__name__ + ": " + str(err), flush=True)
                traceback.print_exc()
        worker_stop(worker, worker_log, worker_log_path)
        for fn in transport_case_li:
            try:
                fn()
                print("PASS " + fn.__name__, flush=True)
            except Exception as err:  # noqa: BLE001 - report every case
                failed_li.append(fn.__name__)
                print("FAIL " + fn.__name__ + ": " + str(err), flush=True)
                traceback.print_exc()
    finally:
        if worker.poll() is None:
            worker.kill()
            worker.wait(timeout=10)
            worker_log.close()
        key_cleanup()
    print(
        "SUMMARY %d passed, %d failed"
        % (len(worker_case_li) + len(transport_case_li) - len(failed_li), len(failed_li)),
        flush=True,
    )
    return 1 if failed_li else 0


if __name__ == "__main__":
    raise SystemExit(main())
