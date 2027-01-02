#!/usr/bin/env python3
"""Marcode sandboxes as Docker containers on this computer.

Called as `docker-sandbox.py <operation>`, with one JSON object on stdin and one on stdout.
Exit code 0 means it worked; anything else means it did not, and stderr says why.
The rules are in docs/sandboxes.md, "Your own provider".
"""
import json
import os
import shlex
import subprocess
import sys
import time

IMAGE = os.environ.get("MARCODE_SANDBOX_IMAGE", "marcode-sandbox")
LABEL = "marcode-sandbox-key"
# More options for `docker run`, such as limits: "--memory 4g --cpus 2".
MORE = shlex.split(os.environ.get("MARCODE_SANDBOX_DOCKER_ARGS", ""))


def call(*args, **more):
    """In bytes: as text, Python would change line ends, and a login with them."""
    try:
        done = subprocess.run(["docker", *args], capture_output=True, **more)
    except FileNotFoundError:
        sys.exit("There is no program `docker` on the PATH of this computer.")
    return done.returncode, done.stdout.decode(errors="replace"), done.stderr.decode(errors="replace")


def docker(*args):
    code, out, err = call(*args)
    if code != 0:
        sys.exit(err.strip() or f"docker {args[0]} failed")
    return out.strip()


def find(key):
    """Fails when Docker cannot be asked: "I do not know" must never look like "there is none"."""
    return docker("ps", "-aq", "--no-trunc", "--filter", f"label={LABEL}={key}").split("\n")[0] or None


def describe(_):
    return {
        "version": 1,
        # The same text on every computer that can manage the same machines, and on no other.
        "account": "docker:" + docker("info", "--format", "{{.ID}}"),
        # This image brings no logins; they come from `env` in config.json.
        "logins": [],
        # `--init` passes this on to `sleep`, which ends the container.
        "stopSelf": "sudo kill -TERM 1",
    }


def create(request):
    known = find(request["key"])
    if known:
        start({"id": known})
        return {"id": known}
    if not docker("images", "-q", IMAGE):
        return {"refused": f"There is no image {IMAGE}. Build it with `docker build -t {IMAGE} examples/docker-sandbox`."}
    return {"id": docker("run", "-d", "--init", "--label", f"{LABEL}={request['key']}",
                         "--name", f"{request['name']}-{request['key'][:8]}", *MORE, IMAGE)}


def state(container):
    code, out, err = call("inspect", "-f", "{{.State.Status}}", container)
    if code != 0:
        if "no such object" in err.lower():
            return "gone"
        sys.exit(err.strip())
    return out.strip()


def status(request):
    return {"state": {"running": "running", "restarting": "starting", "gone": "gone"}.get(state(request["id"]), "stopped")}


def run(request):
    seconds = request["timeoutSeconds"]
    began = time.monotonic()
    # `timeout` ends the command in the container; ending `docker exec` here would leave it running there.
    code, out, err = call("exec", "-i", request["id"], "timeout", "-k", "5", str(seconds), "bash", "-c", request["command"],
                          input=request["stdin"].encode())
    if code in (124, 137) and time.monotonic() - began >= seconds:
        sys.exit(f"A command took longer than {seconds} seconds.")
    # What Docker itself has to say must not look like what the command said.
    if code != 0 and state(request["id"]) != "running":
        sys.exit(err.strip() or "The container is not running.")
    return {"exitCode": code, "stdout": out, "stderr": err}


def start(request):
    if state(request["id"]) == "paused":
        docker("unpause", request["id"])
    docker("start", request["id"])


def stop(request):
    docker("stop", request["id"])


def delete(request):
    if status(request)["state"] != "gone":
        docker("rm", "-f", request["id"])


OPERATIONS = {
    "describe": describe, "create": create, "find": lambda request: {"id": find(request["key"])},
    "run": run, "status": status, "start": start, "stop": stop, "delete": delete,
}

if __name__ == "__main__":
    operation = OPERATIONS.get(sys.argv[1] if len(sys.argv) > 1 else "")
    if not operation:
        sys.exit(f"Unknown operation. Known: {', '.join(OPERATIONS)}")
    print(json.dumps(operation(json.loads(sys.stdin.buffer.read())) or {}))
