"""Example Studio Hub backend in Python. Needs: pip install nats-py"""
from studio_hub import ServiceError, run


async def activate(ext):
    count = await ext.kv.get("python-hello.count", 0)
    ext.log(f"{ext.config.get('greeting', 'Hello')} from Python, count={count}")

    async def bump(data, subject, reply):
        nonlocal count
        count += int(data or 1)
        await ext.kv.put("python-hello.count", count)

    async def ping(data, subject):
        return {"pong": data, "runtime": "python", "count": count}

    await ext.bus.subscribe("python-hello.cmd.bump", bump)
    async def div(data, subject):  # errors travel as standard NATS service errors (code + description)
        if not data.get("b"):
            raise ServiceError(code="400", description="division by zero")
        return data["a"] / data["b"]

    # An operator action: the record is only its shortcut metadata; the backend executes
    # actions.python-hello.bump. Title and description are locale keys in locales/<lang>.json.
    async def bump_action(data, subject, reply):
        await bump(1, subject, reply)

    await ext.bus.subscribe("actions.python-hello.bump", bump_action)
    await ext.actions.register({"id": "bump", "keys": []})

    await ext.bus.serve("python-hello.ping", ping)
    await ext.bus.serve("python-hello.div", div)
    await ext.kv.watch("config.python-hello.>", lambda key, value, meta: ext.log("config", key, value, meta))

    def cleanup():
        ext.log("bye from Python")

    return cleanup


run(activate)
