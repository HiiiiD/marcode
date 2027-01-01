#!/usr/bin/env python3
"""Marcode sandboxes as Docker containers on this computer.

Called as `docker-sandbox.py <operation>`, with one JSON object on stdin and one on stdout.
Exit code 0 means it worked; anything else means it did not, and stderr says why.
The rules are in docs/sandboxes.md, "Your own provider".
"""
import json
import os
import subprocess
import sys

IMAGE = os.environ.get("MARCODE_SANDBOX_IMAGE", "marcode-sandbox")
LABEL = "marcode-sandbox-key"


def docker(*args, **more):
    done = subprocess.run(["docker", *args], capture_output=True, text=True, **more)
    if done.returncode != 0:
        sys.exit(done.stderr.strip() or f"docker {args[0]} failed")
    return done.stdout.strip()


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
        return {"id": known}
    if not docker("images", "-q", IMAGE):
        return {"refused": f"There is no image {IMAGE}. Build it with `docker build -t {IMAGE} examples/docker-sandbox`."}
    return {"id": docker("run", "-d", "--init", "--label", f"{LABEL}={request['key']}",
                         "--name", f"{request['name']}-{request['key'][:8]}", IMAGE)}


def status(request):
    asked = subprocess.run(["docker", "inspect", "-f", "{{.State.Status}}", request["id"]], capture_output=True, text=True)
    if asked.returncode != 0:
        if "no such object" in asked.stderr.lower():
            return {"state": "gone"}
        sys.exit(asked.stderr.strip())
    return {"state": {"running": "running", "created": "starting", "restarting": "starting"}.get(asked.stdout.strip(), "stopped")}


def run(request):
    done = subprocess.run(["docker", "exec", "-i", request["id"], "bash", "-c", request["command"]],
                          input=request["stdin"], capture_output=True, text=True, timeout=request["timeoutSeconds"])
    return {"exitCode": done.returncode, "stdout": done.stdout, "stderr": done.stderr}


def start(request):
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
    print(json.dumps(operation(json.load(sys.stdin)) or {}))
