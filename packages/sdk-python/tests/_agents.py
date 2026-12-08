"""Module-level agents for process-isolation tests (must be importable by a spawned child)."""
import time


def hang_or_echo(message, ctx):
    if message == "hang":
        while True:
            time.sleep(0.05)
    return f"ok:{message}"
