#!/usr/bin/env python3
"""Run a command on a PTY so line-buffered programs flush promptly."""

from __future__ import annotations

import os
import pty
import select
import sys


def exit_code(status: int) -> int:
    if os.WIFEXITED(status):
        return os.WEXITSTATUS(status)
    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return 1


def main() -> int:
    argv = sys.argv[1:]
    if not argv:
        sys.stderr.write("usage: pty_run.py command [args...]\n")
        return 2

    pid, master = pty.fork()
    if pid == 0:
        try:
            os.execvp(argv[0], argv)
        except OSError as error:
            sys.stderr.write(f"{error}\n")
            os._exit(127)

    stdin_open = True
    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()
    while True:
        readers = [master]
        if stdin_open:
            readers.append(stdin_fd)
        try:
            readable, _, _ = select.select(readers, [], [])
        except InterruptedError:
            continue
        if master in readable:
            try:
                data = os.read(master, 4096)
            except OSError:
                data = b""
            if not data:
                break
            os.write(stdout_fd, data)
        if stdin_open and stdin_fd in readable:
            data = os.read(stdin_fd, 4096)
            if not data:
                stdin_open = False
            else:
                os.write(master, data)

    _, status = os.waitpid(pid, 0)
    return exit_code(status)


if __name__ == "__main__":
    raise SystemExit(main())
