"""Client behaviour: auth, exact amounts, errors, paging, and API coverage."""

import io
import json
import re
import urllib.error
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

from nostro_client import Client, ProblemError, parse_money

API_KEY = "super-secret-key"
ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"


class FakeResponse:
    def __init__(self, payload: bytes, status: int = 200, content_type: str = "application/json") -> None:
        self.payload = payload
        self.status = status
        self.headers = {"Content-Type": content_type}

    def read(self) -> bytes:
        return self.payload

    def __enter__(self) -> "FakeResponse":
        return self

    def __exit__(self, *args: Any) -> bool:
        return False


class FakeOpener:
    """Minimal ``OpenerDirector`` stand-in that records requests."""

    def __init__(self, *responses: Any) -> None:
        self.responses = list(responses)
        self.requests: list[Any] = []

    def open(self, request: Any, timeout: float | None = None) -> FakeResponse:
        self.requests.append(request)
        result = self.responses.pop(0)
        if isinstance(result, Exception):
            raise result
        return result


def problem(status: int, code: str, detail: str) -> urllib.error.HTTPError:
    payload = json.dumps(
        {"type": "about:blank", "title": "Conflict", "status": status, "code": code, "detail": detail}
    ).encode("utf-8")
    return urllib.error.HTTPError(
        "http://example.test/v1/exceptions/ex-1/resolve", status, "err", {}, io.BytesIO(payload)
    )


def test_sends_bearer_key_and_amounts_as_strings():
    opener = FakeOpener(FakeResponse(b'{"id":"e1"}', status=201))
    client = Client("http://example.test/", API_KEY, opener=opener)
    huge = "123456789012345678901234567890123456789"

    result = client.create_expectation(reference="inv-1", account=ACCOUNT, amount=Decimal(huge))

    assert result == {"id": "e1"}
    request = opener.requests[0]
    assert request.full_url == "http://example.test/v1/expectations"
    assert request.get_header("Authorization") == f"Bearer {API_KEY}"
    assert request.get_header("Content-type") == "application/json"
    body = json.loads(request.data)
    assert body["amount"] == huge
    assert isinstance(body["amount"], str)
    assert "asset" not in body  # omitted optional fields are not sent as null
    assert all(not isinstance(v, float) for v in body.values())


def test_create_schedule_sends_day_counts_as_integers():
    opener = FakeOpener(FakeResponse(b'{"id":"s1","dueAfterDays":2,"expiresAfterDays":14}', status=201))
    client = Client("http://example.test", API_KEY, opener=opener)

    result = client.create_schedule(
        referencePattern="SUB-{period}",
        account=ACCOUNT,
        amount="10",
        cadence={"kind": "daily"},
        startAt="2026-01-01T00:00:00Z",
        dueAfterDays=2,
        expiresAfterDays=14,
    )

    assert result["dueAfterDays"] == 2
    body = json.loads(opener.requests[0].data)
    assert body["dueAfterDays"] == 2 and body["expiresAfterDays"] == 14
    assert body["amount"] == "10"

    opener.responses.append(FakeResponse(b'{"id":"s2"}', status=201))
    client.create_schedule(
        referencePattern="R-{period}", account=ACCOUNT, amount="1", cadence={"kind": "daily"}, startAt="2026-01-01T00:00:00Z"
    )
    assert "dueAfterDays" not in json.loads(opener.requests[1].data)


def test_float_amount_is_refused_before_any_request():
    opener = FakeOpener(FakeResponse(b"{}"))
    client = Client("http://example.test", API_KEY, opener=opener)
    with pytest.raises(TypeError):
        client.create_expectation(reference="inv-1", account=ACCOUNT, amount=1.5)
    assert opener.requests == []


def test_amounts_in_nested_bodies_are_strings():
    opener = FakeOpener(FakeResponse(b'{"applied":1}'))
    client = Client("http://example.test", API_KEY, opener=opener)
    client.resolve_exception(
        "ex-1",
        decision={
            "action": "apply",
            "note": "paid",
            "allocations": [{"reference": "inv-1", "amount": Decimal("0.10000000000000001")}],
        },
    )
    body = json.loads(opener.requests[0].data)
    assert body["allocations"][0]["amount"] == "0.10000000000000001"


def test_money_supplies_the_full_asset_when_omitted():
    opener = FakeOpener(FakeResponse(b"{}", status=201))
    client = Client("http://example.test", API_KEY, opener=opener)
    money = parse_money("10.25", "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN")
    client.create_expectation(reference="inv-2", account=ACCOUNT, amount=money)
    body = json.loads(opener.requests[0].data)
    assert body["asset"] == money.asset
    assert body["amount"] == "10.25"


def test_409_resolution_refusal_surfaces_the_code_without_leaking_the_key():
    opener = FakeOpener(problem(409, "resolution_refused", "A lookalike asset cannot be applied."))
    client = Client("http://example.test", API_KEY, opener=opener)
    with pytest.raises(ProblemError) as caught:
        client.resolve_exception("ex-1", decision={"action": "close", "note": "nope"})
    err = caught.value
    assert err.status == 409
    assert err.code == "resolution_refused"
    assert err.detail == "A lookalike asset cannot be applied."
    assert err.title == "Conflict"
    assert err.type == "about:blank"
    assert API_KEY not in str(err)


def test_paging_follows_next_past_one_page():
    pages = [
        FakeResponse(json.dumps({"data": [{"seq": 1}, {"seq": 2}], "next": 2}).encode()),
        FakeResponse(json.dumps({"data": [{"seq": 3}, {"seq": 4}], "next": 4}).encode()),
        FakeResponse(json.dumps({"data": [{"seq": 5}], "next": None}).encode()),
    ]
    opener = FakeOpener(*pages)
    client = Client("http://example.test", API_KEY, opener=opener)

    rows = list(client.list_movements(limit=2))

    assert [row["seq"] for row in rows] == [1, 2, 3, 4, 5]
    queries = [request.full_url for request in opener.requests]
    assert queries == [
        "http://example.test/v1/movements?limit=2",
        "http://example.test/v1/movements?after=2&limit=2",
        "http://example.test/v1/movements?after=4&limit=2",
    ]


def test_paging_supports_items_pages_and_stops_on_a_repeated_cursor():
    opener = FakeOpener(
        FakeResponse(json.dumps({"items": [{"id": "a"}], "next": 7}).encode()),
        FakeResponse(json.dumps({"items": [{"id": "b"}], "next": 7}).encode()),
    )
    client = Client("http://example.test", API_KEY, opener=opener)
    assert list(client.list_schedules()) == [{"id": "a"}, {"id": "b"}]


def test_query_names_match_openapi_including_reserved_words():
    opener = FakeOpener(FakeResponse(b"{}"))
    client = Client("http://example.test", API_KEY, opener=opener)
    list(client.list_movements(from_="2026-01-01T00:00:00Z", entityId="tenant-1", limit=5))
    query = opener.requests[0].full_url
    assert "from=2026-01-01T00%3A00%3A00Z" in query
    assert "entityId=tenant-1" in query

    opener = FakeOpener(FakeResponse(b"{}"))
    client = Client("http://example.test", API_KEY, opener=opener)
    client.move_account(from_="expenses:old", to_="expenses:new")
    assert json.loads(opener.requests[0].data) == {"from": "expenses:old", "to": "expenses:new"}


def test_gains_report_and_chart_routes():
    opener = FakeOpener(FakeResponse(b'{"method":"lifo"}'), FakeResponse(b'{"version":null}'))
    client = Client("http://example.test", API_KEY, opener=opener)
    assert client.gains_report(asset="native", method="lifo", from_="2026-01-01T00:00:00Z") == {"method": "lifo"}
    url = opener.requests[0].full_url
    assert url.startswith("http://example.test/v1/reports/gains?")
    assert "asset=native" in url and "method=lifo" in url and "from=2026-01-01" in url
    assert client.get_chart() == {"version": None}
    assert opener.requests[1].full_url == "http://example.test/v1/chart"


def test_export_journal_returns_csv_text():
    opener = FakeOpener(FakeResponse(b"sequence,date\r\n1,2026-01-01\r\n", content_type="text/csv"))
    client = Client("http://example.test", API_KEY, opener=opener)
    assert client.export_journal() == "sequence,date\r\n1,2026-01-01\r\n"
    assert opener.requests[0].get_header("Accept") == "text/csv"


def test_export_journal_sends_reporting_currency_options():
    opener = FakeOpener(FakeResponse(b"sequence\r\n", content_type="text/csv"))
    client = Client("http://example.test", API_KEY, opener=opener)
    client.export_journal(
        inReportingCurrency=True, reportingAsset="USD", price=["native=0.1", "EURC:GA=1.1"], dimension=["project"]
    )
    url = opener.requests[0].full_url
    assert "inReportingCurrency=true" in url and "reportingAsset=USD" in url
    assert "price=native%3D0.1" in url and "price=EURC%3AGA%3D1.1" in url and "dimension=project" in url


def test_every_openapi_operation_id_has_a_client_method():
    """Hand-written methods must cover the server's whole operation surface."""
    root = Path(__file__).resolve().parents[3]
    source = (root / "packages" / "server" / "src" / "openapi.ts").read_text(encoding="utf-8")
    operation_ids = set(re.findall(r"operationId:\s*'([A-Za-z0-9]+)'", source))
    assert len(operation_ids) >= 39

    def snake(name: str) -> str:
        name = re.sub(r"(.)([A-Z][a-z]+)", r"\1_\2", name)
        name = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", name)
        return name.lower()

    expected = {snake(op) for op in operation_ids}
    missing = sorted(name for name in expected if not hasattr(Client, name))
    assert missing == [], f"Client is missing operationIds: {missing}"


def test_get_payment_request_sends_the_network_and_quotes_the_id():
    body = {
        "expectationId": "e/1",
        "reference": "INV-1",
        "network": "testnet",
        "account": ACCOUNT,
        "muxedAddress": None,
        "memo": {"type": "text", "value": "INV-1"},
        "amount": "25.0000000",
        "asset": "native",
        "uri": "web+stellar:pay?destination=G&amount=25",
        "warnings": [],
    }
    opener = FakeOpener(FakeResponse(json.dumps(body).encode("utf-8")))
    client = Client("http://example.test", API_KEY, opener=opener)
    assert client.get_payment_request("e/1", network="testnet") == body
    request = opener.requests[0]
    assert request.get_method() == "GET"
    assert request.full_url == "http://example.test/v1/expectations/e%2F1/payment-request?network=testnet"


def test_list_movements_sends_the_memo_filter():
    opener = FakeOpener(FakeResponse(b'{"data":[],"next":null}'))
    client = Client("http://example.test", API_KEY, opener=opener)
    assert client.list_movements_page(memo="INV 1042", txHash="a" * 64) == {"data": [], "next": None}
    url = opener.requests[0].full_url
    assert "memo=INV+1042" in url or "memo=INV%201042" in url
    assert "txHash=" + "a" * 64 in url


def test_wallet_limit_bounds_are_exact_strings_and_floats_are_refused():
    limit = {"id": "l1", "account": ACCOUNT, "asset": "native", "minAmount": "10", "maxAmount": "0.0000001"}
    opener = FakeOpener(FakeResponse(json.dumps(limit).encode()), FakeResponse(json.dumps(limit).encode()))
    client = Client("http://example.test", API_KEY, opener=opener)
    assert client.set_wallet_limit(account=ACCOUNT, asset="native", minAmount="10", maxAmount=Decimal("1E-7")) == limit
    assert client.create_wallet_limit(account=ACCOUNT, asset="native", maxAmount=parse_money("0.0000001", "native"))
    put, post = opener.requests
    assert (put.get_method(), put.full_url) == ("PUT", "http://example.test/v1/limits")
    assert json.loads(put.data) == {"account": ACCOUNT, "asset": "native", "minAmount": "10", "maxAmount": "0.0000001"}
    assert (post.get_method(), post.full_url) == ("POST", "http://example.test/v1/limits")
    assert json.loads(post.data) == {"account": ACCOUNT, "asset": "native", "maxAmount": "0.0000001"}
    with pytest.raises(TypeError):
        client.set_wallet_limit(account=ACCOUNT, asset="native", minAmount=1.5)
    assert len(opener.requests) == 2


def test_wallet_limit_list_and_remove_routes():
    opener = FakeOpener(FakeResponse(b'{"data":[{"id":"l1"}]}'), FakeResponse(b"", status=204))
    client = Client("http://example.test", API_KEY, opener=opener)
    assert client.list_wallet_limits(account=ACCOUNT) == [{"id": "l1"}]
    assert client.remove_wallet_limit(account=ACCOUNT, asset="USDC:" + ACCOUNT) is None
    listed, removed = opener.requests
    assert listed.full_url == f"http://example.test/v1/limits?account={ACCOUNT}"
    assert removed.get_method() == "DELETE"
    assert removed.full_url == f"http://example.test/v1/limits?account={ACCOUNT}&asset=USDC%3A{ACCOUNT}"


def test_tokens_routes():
    token = {"network": "testnet", "asset": "contract:C" + "A" * 55, "decimals": 7}
    opener = FakeOpener(FakeResponse(json.dumps({"data": [token]}).encode()), FakeResponse(json.dumps(token).encode(), status=201))
    client = Client("http://example.test", API_KEY, opener=opener)
    assert client.list_tokens(network="testnet") == [token]
    assert client.register_token(network="testnet", asset=token["asset"], decimals=7) == token
    listed, registered = opener.requests
    assert listed.full_url == "http://example.test/v1/tokens?network=testnet"
    assert registered.get_method() == "POST"
    assert json.loads(registered.data) == {"network": "testnet", "asset": token["asset"], "decimals": 7}


def test_claimable_balances_page_through_next_and_send_all_as_true():
    opener = FakeOpener(
        FakeResponse(json.dumps({"data": [{"seq": 1, "amount": "5"}], "next": 1}).encode()),
        FakeResponse(json.dumps({"data": [{"seq": 2, "amount": "6"}], "next": None}).encode()),
    )
    client = Client("http://example.test", API_KEY, opener=opener)
    rows = list(client.list_claimable_balances(status="waiting", all=True, limit=1))
    assert [row["seq"] for row in rows] == [1, 2]
    first, second = opener.requests
    assert first.full_url == "http://example.test/v1/claimable-balances?limit=1&status=waiting&all=true"
    assert second.full_url == "http://example.test/v1/claimable-balances?after=1&limit=1&status=waiting&all=true"
