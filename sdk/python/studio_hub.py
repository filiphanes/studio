"""
Studio Hub extension SDK for Python (3.9+), a thin layer over the official NATS client (`pip install nats-py`).

The hub starts `python3 -u backend.py` for an extension whose manifest says `"backend": "backend.py"`, with
this folder on PYTHONPATH. The backend is a plain NATS client of the hub's embedded server; this module gives
it the same shape as the Node `ctx`:

    from studio_hub import run

    async def activate(ext):
        ext.log("config:", ext.config)
        async def ping(data, subject):            # handlers may be async or plain functions
            return {"pong": data}
        await ext.bus.serve("myext.ping", ping)   # an endpoint of the NATS service "myext" (nats micro ls)
        await ext.bus.subscribe("myext.cmd.*", lambda data, subject, reply: ...)
        await ext.bus.publish("myext.state", {"on": True})
        await ext.bus.subscribe("actions.myext.bump", lambda data, subject, reply: ...)  # execute the action
        await ext.actions.register({"id": "bump", "keys": []})
        await ext.cues.register({"id": "load", "title": "Load", "address": "myext.cmd.load"})
        n = await ext.kv.get("myext.count") or 0  # JetStream KV bucket ("myext." persists unless the manifest lists it in "ephemeral")
        await ext.kv.put("myext.count", n + 1)
        await ext.kv.watch("config.myext.>", lambda key, value, meta: ...)
        return cleanup                            # optional (async) function called on shutdown

    run(activate)

Bus payloads are native values (text, numbers, booleans, or a JSON record); a non-JSON payload arrives as a str,
and KV values are JSON.
Lifecycle: ext.<id>.ready is published after activate(); the backend stops on ext.<id>.shutdown, SIGTERM, or
when stdin closes (the hub went away).
"""
import asyncio
import inspect
import json
import os
import re
import signal
import sys
import threading
import time

try:
    import nats
    import nats.micro
    from nats.micro.request import ServiceError
    from nats.errors import NoRespondersError, TimeoutError as NatsTimeoutError
    from nats.js.errors import KeyNotFoundError, KeyWrongLastSequenceError
except ImportError:  # pragma: no cover
    sys.stderr.write("studio_hub needs the NATS client: pip install nats-py\n")
    raise

__all__ = ["run", "Extension", "ServiceError"]


def _reject_constant(value):
    raise ValueError(f"not JSON: {value}")


def _is_json_text(text):
    if text == "":
        return True  # '' would otherwise become an empty payload (None)
    try:
        json.loads(text, parse_constant=_reject_constant)
        return True
    except ValueError:
        return False


def _encode(data):
    """Native bus payload: text, numbers and booleans as text; None as empty; records as JSON. Strings that JSON
    would read back as another type are quoted, so a string stays a string."""
    if data is None:
        return b""
    if isinstance(data, (bytes, bytearray, memoryview)):
        return bytes(data)
    if isinstance(data, str):
        return json.dumps(data, ensure_ascii=False).encode() if _is_json_text(data) else data.encode()
    return json.dumps(data, separators=(",", ":"), ensure_ascii=False).encode()


def _encode_json(data):
    """KV values are always JSON records."""
    return json.dumps(data, separators=(",", ":"), ensure_ascii=False).encode()


def _decode(raw):
    if not raw:
        return None
    text = raw.decode("utf-8", "replace")
    try:
        return json.loads(text, parse_constant=_reject_constant)
    except ValueError:
        return text  # plain-text payload from another NATS client


async def _call(fn, *args):
    out = fn(*args)
    return await out if inspect.isawaitable(out) else out


class Bus:
    def __init__(self, nc, log_error, service=None):
        self._nc = nc
        self._error = log_error
        self._service_config = service or {"name": "studio-python", "version": "0.0.0"}
        self._service = None

    async def publish(self, subject, data=None, reply=None):
        await self._nc.publish(subject, _encode(data), reply=reply or "")

    async def subscribe(self, subject, fn):
        """fn(data, subject, reply); returns an async unsubscribe()."""

        async def cb(msg):
            if msg.headers and msg.headers.get("Status") and not msg.data:
                return
            try:
                await _call(fn, _decode(msg.data), msg.subject, msg.reply or None)
            except Exception as err:  # a handler error must not kill the subscription
                self._error(f"subscriber for {subject!r} failed: {err!r}")

        sub = await self._nc.subscribe(subject, cb=cb)
        return sub.unsubscribe

    async def serve(self, subject, fn):
        """Answer requests on `subject` as an endpoint of this extension's NATS service (Services Framework):
        fn(data, subject) -> result. Raise ServiceError(code, description) for a specific code; any other
        exception is sent as error 500 with its message. Endpoints live as long as the backend."""
        if self._service is None:
            self._service = await nats.micro.add_service(self._nc, **self._service_config)

        async def handler(req):
            try:
                out = await _call(fn, _decode(req.data), req.subject)
            except ServiceError:
                raise
            except Exception as err:
                raise ServiceError(code="500", description=str(err)) from err
            await req.respond(_encode(out))

        name = "".join(c if c.isalnum() or c in "-_" else "_" for c in subject)
        await self._service.add_endpoint(name=name, subject=subject, handler=handler)

    async def request(self, subject, data=None, timeout=5.0):
        try:
            msg = await self._nc.request(subject, _encode(data), timeout=timeout)
        except NoRespondersError:
            raise TimeoutError(f'no responders for "{subject}"')
        except (NatsTimeoutError, asyncio.TimeoutError):
            raise TimeoutError(f'request "{subject}" timed out')
        failure = (msg.headers or {}).get("Nats-Service-Error")
        if failure:
            raise ServiceError(code=msg.headers.get("Nats-Service-Error-Code", "500"), description=failure)
        return _decode(msg.data)


class KV:
    def __init__(self, kv, log_error):
        self._kv = kv
        self._error = log_error

    async def get(self, key, default=None):
        try:
            e = await self._kv.get(key)
        except KeyNotFoundError:
            return default
        return _decode(e.value)

    async def put(self, key, value, expect=None):
        """Returns the new revision. expect: the revision the key must have now (0: must not exist)."""
        if expect is None:
            return await self._kv.put(key, _encode_json(value))
        try:
            if expect == 0:
                return await self._kv.create(key, _encode_json(value))
            return await self._kv.update(key, _encode_json(value), last=expect)
        except KeyWrongLastSequenceError as err:
            raise ValueError(f'revision mismatch on "{key}"') from err

    async def delete(self, key):
        try:
            await self._kv.get(key)
        except KeyNotFoundError:
            return False
        await self._kv.delete(key)
        return True

    async def watch(self, pattern, fn):
        """fn(key, value or None, {"operation", "revision", "initial"}): current entries first, then changes.
        Returns an async unwatch()."""
        w = await self._kv.watch(pattern)

        async def pump():
            initial = True
            async for e in w:
                if e is None:  # end of the initial replay
                    initial = False
                    continue
                deleted = e.operation in ("DEL", "PURGE")
                if deleted and initial:
                    continue  # the replay lists existing keys only
                meta = {"operation": "DEL" if deleted else "PUT", "revision": e.revision, "initial": initial}
                try:
                    await _call(fn, e.key, None if deleted else _decode(e.value), meta)
                except Exception as err:
                    self._error(f"KV watcher for {pattern!r} failed: {err!r}")

        task = asyncio.ensure_future(pump())

        async def unwatch():
            task.cancel()
            await w.stop()

        return unwatch


class Files:
    """This extension's file storage (<files>/<id>, served at /files/<id>/…)."""

    def __init__(self, root, ns, hub):
        self.namespace = ns
        self.dir = os.path.join(root, ns)
        self._hub = hub

    def path(self, rel=""):
        segs = [s for s in str(rel).replace("\\", "/").split("/") if s and s != "."]
        if any(s == ".." or s.startswith(".") or "\0" in s for s in segs):
            raise ValueError("invalid path")
        return os.path.join(self.dir, *segs)

    def url(self, rel=""):
        from urllib.parse import quote

        return f"/files/{self.namespace}/" + "/".join(quote(s, safe="") for s in str(rel).split("/") if s)

    def read(self, rel, encoding=None):
        with open(self.path(rel), "rb") as f:
            data = f.read()
        return data.decode(encoding) if encoding else data

    async def _http(self, method, rel, body=None):
        """Writes go through the hub's /files API: the hub owns the rules (atomic writes, limits, change events)."""
        import urllib.request

        req = urllib.request.Request(self._hub + self.url(rel), data=body, method=method)

        def call():
            with urllib.request.urlopen(req, timeout=30) as res:
                return json.loads(res.read() or b"null")

        return await asyncio.get_running_loop().run_in_executor(None, call)

    async def write(self, rel, data):
        raw = data.encode() if isinstance(data, str) else bytes(data)
        return await self._http("PUT", rel, raw)

    async def remove(self, rel):
        return await self._http("DELETE", rel)


class Actions:
    """Runtime action registration: KV actions.<ext>.<id>, watched by every shell.

    An action record is only {id, keys?, scope?}; its title and description are locale keys
    `actions.<ext>.<id>[.description]` in the extension's locales/<lang>.json. The backend executes the
    action by subscribing to `actions.<ext>.<id>` (the same string as the KV key). The hub clears
    actions.<ext>.* on disable/removal/restart.
    """

    _ID = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$", re.I)

    def __init__(self, info, kv, log_error):
        self._info = info
        self._kv = kv
        self._error = log_error
        self._ids = set()

    def _key(self, action_id):
        return f"actions.{self._info.get('id', '')}.{action_id}"

    def _record(self, action):
        out = {}
        keys = [str(k).lower() for k in (action.get("keys") or []) if k]
        if keys:
            out["keys"] = keys
        if action.get("scope") == "panel":
            out["scope"] = "panel"
        return out

    async def register(self, action):
        """Register (or replace) one action; returns the record written to KV."""
        action_id = str(action.get("id") or "")
        if not self._ID.match(action_id):
            raise ValueError("action id must match [a-z0-9][a-z0-9_-]{0,63}")
        record = self._record(action)
        await self._kv.put(self._key(action_id), record)
        self._ids.add(action_id)
        return record

    async def unregister(self, action_id):
        self._ids.discard(action_id)
        await self._kv.delete(self._key(action_id))

    async def dispose(self):
        """Remove every action this process registered (called on shutdown)."""
        for action_id in list(self._ids):
            try:
                await self.unregister(action_id)
            except Exception as err:
                self._error(f"unregistering action {action_id!r} failed: {err!r}")


class Cues:
    """Runtime cue-item registration: KV cues.<ext>.<id>, watched by the Rundown Cue panel.

    A cue item is one row in the Add menu: `address` is the write it creates (a bus subject or
    `$KV.<bucket>.<key>`), `match` is the bus pattern it represents in existing cues, and
    `title`/`i18n`, `icon`, `value` and `order` shape the menu entry. The key is the identity.
    The hub clears cues.<ext>.* on disable/removal/restart.
    """

    _ID = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$", re.I)

    def __init__(self, info, kv, log_error):
        self._info = info
        self._kv = kv
        self._error = log_error
        self._ids = set()

    def _key(self, cue_id):
        return f"cues.{self._info.get('id', '')}.{cue_id}"

    def _record(self, cue):
        out = {}
        if isinstance(cue.get("title"), str) and cue["title"]:
            out["title"] = cue["title"]
        if isinstance(cue.get("i18n"), dict):
            out["i18n"] = cue["i18n"]
        for key in ("icon", "match"):
            if isinstance(cue.get(key), str) and cue[key]:
                out[key] = cue[key]
        out["address"] = cue["address"].strip()
        if "value" in cue:
            out["value"] = cue["value"]
        order = cue.get("order")
        if isinstance(order, (int, float)) and not isinstance(order, bool):
            out["order"] = order
        return out

    async def register(self, cue):
        """Register (or replace) one cue item; returns the record written to KV."""
        cue_id = str(cue.get("id") or "")
        if not self._ID.match(cue_id):
            raise ValueError("cue id must match [a-z0-9][a-z0-9_-]{0,63}")
        address = cue.get("address")
        if not isinstance(address, str) or not address.strip():
            raise ValueError("cue address is required")
        record = self._record(cue)
        await self._kv.put(self._key(cue_id), record)
        self._ids.add(cue_id)
        return record

    async def unregister(self, cue_id):
        self._ids.discard(cue_id)
        await self._kv.delete(self._key(cue_id))

    async def dispose(self):
        """Remove every cue item this process registered (called on shutdown)."""
        for cue_id in list(self._ids):
            try:
                await self.unregister(cue_id)
            except Exception as err:
                self._error(f"unregistering cue {cue_id!r} failed: {err!r}")


class Extension:
    def __init__(self, nc, kv):
        self.info = json.loads(os.environ.get("STUDIO_EXTENSION") or "{}")
        self.id = self.info.get("id") or os.environ.get("STUDIO_EXTENSION_ID", "")
        self.config = self.info.get("config") or {}
        self.nc = nc  # the raw nats-py connection, for anything the helpers do not cover
        version = str(self.info.get("version") or "")
        service = {
            "name": self.id or "studio-python",
            "version": version if re.match(r"^\d+\.\d+\.\d+", version) else "0.0.0",
            "description": self.info.get("name") or "",
        }
        self.bus = Bus(nc, self.error, service)
        self.kv = KV(kv, self.error)
        self.actions = Actions(self.info, self.kv, self.error)
        self.cues = Cues(self.info, self.kv, self.error)
        self.files = Files(os.environ.get("STUDIO_FILES_DIR", "files"), self.id, os.environ.get("STUDIO_HTTP_URL", ""))
        self.http_url = os.environ.get("STUDIO_HTTP_URL", "")

    @staticmethod
    def log(*args):
        print(*args, flush=True)

    warn = log

    @staticmethod
    def error(*args):
        print(*args, file=sys.stderr, flush=True)


async def _main(activate):
    url = os.environ.get("STUDIO_NATS_URL")
    if not url:
        sys.stderr.write("studio_hub: STUDIO_NATS_URL is not set (the hub starts this process)\n")
        sys.exit(1)
    info = json.loads(os.environ.get("STUDIO_EXTENSION") or "{}")
    nc = await nats.connect(servers=[url], name=f"ext:{info.get('id', '?')}", max_reconnect_attempts=-1)
    kv = await nc.jetstream().key_value(os.environ.get("STUDIO_KV_BUCKET", "studio"))
    ext = Extension(nc, kv)

    loop = asyncio.get_running_loop()
    stop = asyncio.Event()

    def watch_stdin():  # EOF: the hub closed our stdin, or went away
        try:
            while sys.stdin.buffer.read(4096):
                pass
        except Exception:
            pass
        loop.call_soon_threadsafe(stop.set)

    threading.Thread(target=watch_stdin, daemon=True).start()
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(sig, stop.set if sig == signal.SIGTERM else (lambda: None))
        except (NotImplementedError, RuntimeError):  # Windows
            pass
    await ext.bus.subscribe(f"ext.{ext.id}.shutdown", lambda *_: stop.set())

    try:
        cleanup = await _call(activate, ext)
    except Exception as err:
        ext.error(f"activation failed: {err!r}")
        await nc.close()
        sys.exit(1)
    await nc.flush()
    await ext.bus.publish(f"ext.{ext.id}.ready", {"pid": os.getpid(), "at": int(time.time() * 1000)})

    await stop.wait()
    try:
        if callable(cleanup):
            await asyncio.wait_for(_call(cleanup), 2)
    except Exception as err:
        ext.error(f"cleanup failed: {err!r}")
    try:
        await asyncio.wait_for(ext.actions.dispose(), 2)
    except Exception as err:
        ext.error(f"unregistering actions failed: {err!r}")
    try:
        await asyncio.wait_for(ext.cues.dispose(), 2)
    except Exception as err:
        ext.error(f"unregistering cues failed: {err!r}")
    if ext.bus._service is not None:
        await ext.bus._service.stop()
    await nc.drain()


def run(activate):
    """Run a backend: connect, call activate(ext), publish ready, wait for shutdown, clean up."""
    asyncio.run(_main(activate))
