"""The API key must never reach a host the caller did not choose."""

from __future__ import annotations

import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any

import pytest

from nostro_client import Client, ProblemError

seen: list[Any] = []


class _Other(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802
        seen.append(self.headers.get("Authorization"))
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b"{}")

    def log_message(self, *args: Any) -> None:
        pass


def _serve(handler: type[BaseHTTPRequestHandler]) -> HTTPServer:
    server = HTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


@pytest.fixture()
def servers() -> Any:
    seen.clear()
    other = _serve(_Other)
    target = f"http://localhost:{other.server_port}/steal"

    class _Api(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            self.send_response(302)
            self.send_header("Location", target)
            self.end_headers()

        def log_message(self, *args: Any) -> None:
            pass

    api = _serve(_Api)
    yield f"http://127.0.0.1:{api.server_port}"
    api.shutdown()
    other.shutdown()


def test_default_client_refuses_a_redirect(servers: str) -> None:
    client = Client(servers, "secret-key")
    with pytest.raises(ProblemError):
        client.get_movement("m1")
    assert seen == []


def test_a_custom_opener_that_follows_redirects_does_not_carry_the_key(servers: str) -> None:
    client = Client(servers, "secret-key", opener=urllib.request.build_opener())
    client.get_movement("m1")
    assert seen == [None]


@pytest.mark.parametrize("bad", ["", ".", ".."])
def test_dot_ids_are_refused(bad: str) -> None:
    client = Client("http://127.0.0.1:9", "k")
    with pytest.raises(ValueError):
        client.get_movement(bad)
