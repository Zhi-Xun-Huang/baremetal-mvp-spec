"""All external commands have an injected, bounded-time boundary; no shell."""
from collections import deque
from dataclasses import dataclass, field
import subprocess
from typing import Protocol


@dataclass(frozen=True)
class CommandResult:
    returncode: int = 0
    stdout: bytes = field(default=b'', repr=False)
    stderr: bytes = field(default=b'', repr=False)

    def text(self):
        return self.stdout.decode('utf-8', errors='replace')


class CommandError(RuntimeError):
    def __init__(self):
        super().__init__('COMMAND_EXECUTION_FAILED')


class CommandTimeout(CommandError):
    def __init__(self, stdout=b''):
        RuntimeError.__init__(self, 'COMMAND_TIMEOUT')
        self.partial = stdout if isinstance(stdout, bytes) else b''


class Commands(Protocol):
    def run(self, argv: tuple[str, ...], *, timeout: float) -> CommandResult: ...


class SubprocessCommands:
    def run(self, argv, *, timeout):
        if not isinstance(timeout, (int, float)) or timeout <= 0 or isinstance(argv, str):
            raise CommandError()
        try:
            result = subprocess.run(list(argv), capture_output=True, timeout=timeout,
                                    check=False, shell=False, stdin=subprocess.DEVNULL)
            return CommandResult(result.returncode, result.stdout, result.stderr)
        except subprocess.TimeoutExpired as error:
            raise CommandTimeout(error.stdout) from None
        except OSError:
            raise CommandError() from None


class FakeCommands:
    """Exact argv -> queued synthetic outcomes. Missing fixtures fail closed."""
    def __init__(self, fixtures):
        self.fixtures = {tuple(k): deque(v if isinstance(v, list) else [v]) for k, v in fixtures.items()}
        self.calls = []

    def run(self, argv, *, timeout):
        key = tuple(argv)
        self.calls.append((key, timeout))
        queue = self.fixtures.get(key)
        if not queue or timeout <= 0:
            raise CommandError()
        outcome = queue.popleft()
        if isinstance(outcome, Exception):
            raise outcome
        if not isinstance(outcome, CommandResult):
            raise CommandError()
        return outcome
