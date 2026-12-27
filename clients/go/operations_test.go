package nostro

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestWalletLimitMethodsSendExactStrings(t *testing.T) {
	type call struct{ method, url, body string }
	var calls []call
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		calls = append(calls, call{r.Method, r.URL.String(), string(b)})
		w.Header().Set("Content-Type", "application/json")
		switch r.Method {
		case http.MethodDelete:
			w.WriteHeader(http.StatusNoContent)
		case http.MethodGet:
			_, _ = w.Write([]byte(`{"data":[{"id":"l1","account":"G","asset":"native","minAmount":"10","maxAmount":null,"createdAt":"t","updatedAt":"t"}]}`))
		default:
			_, _ = w.Write([]byte(`{"id":"l1","account":"G","asset":"native","minAmount":"10","maxAmount":"0.0000001","createdAt":"t","updatedAt":"t"}`))
		}
	}))
	defer srv.Close()
	c := NewClient(srv.URL, "key")
	ctx := context.Background()
	req := WalletLimitRequest{Account: "G", Asset: "native", MinAmount: ptr(Quantity("10")), MaxAmount: ptr(Quantity("0.0000001"))}
	got, err := c.SetWalletLimit(ctx, req)
	if err != nil {
		t.Fatalf("set: %v", err)
	}
	if got.MaxAmount == nil || *got.MaxAmount != "0.0000001" {
		t.Fatalf("max amount: %+v", got)
	}
	if _, err := c.CreateWalletLimit(ctx, WalletLimitRequest{Account: "G", Asset: "native", MinAmount: ptr(Quantity("10"))}); err != nil {
		t.Fatalf("create: %v", err)
	}
	list, err := c.ListWalletLimits(ctx, &ListOptions{Query: map[string]string{"account": "G"}})
	if err != nil || len(list.Data) != 1 || list.Data[0].MaxAmount != nil {
		t.Fatalf("list: %+v %v", list, err)
	}
	if err := c.RemoveWalletLimit(ctx, "G", "USDC:GISSUER"); err != nil {
		t.Fatalf("remove: %v", err)
	}
	want := []call{
		{"PUT", "/v1/limits", `{"account":"G","asset":"native","minAmount":"10","maxAmount":"0.0000001"}`},
		{"POST", "/v1/limits", `{"account":"G","asset":"native","minAmount":"10"}`},
		{"GET", "/v1/limits?account=G", ""},
		{"DELETE", "/v1/limits?account=G&asset=USDC%3AGISSUER", ""},
	}
	if len(calls) != len(want) {
		t.Fatalf("calls: %#v", calls)
	}
	for i := range want {
		if calls[i] != want[i] {
			t.Fatalf("call %d: got %#v want %#v", i, calls[i], want[i])
		}
	}
}

func TestTokensAndClaimableBalances(t *testing.T) {
	var urls []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		urls = append(urls, r.Method+" "+r.URL.String())
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/v1/tokens" && r.Method == http.MethodPost:
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"network":"testnet","asset":"native","canonicalAsset":null,"contractId":null,"decimals":7,"symbol":null,"name":null,"createdAt":"t","updatedAt":"t"}`))
		case r.URL.Path == "/v1/tokens":
			_, _ = w.Write([]byte(`{"data":[{"network":"testnet","asset":"native","canonicalAsset":null,"contractId":null,"decimals":7,"symbol":"XLM","name":null,"createdAt":"t","updatedAt":"t"}]}`))
		case r.URL.Query().Get("after") == "":
			_, _ = w.Write([]byte(`{"data":[{"id":"c1","seq":1,"amount":"5.0000001","asset":"native","status":"waiting","matchingExpectation":{"id":"e1","reference":"INV-1","amount":"5.0000001","asset":"native","status":"open"}}],"next":1}`))
		default:
			_, _ = w.Write([]byte(`{"data":[{"id":"c2","seq":2,"amount":"1","asset":"native","status":"waiting","matchingExpectation":null}],"next":null}`))
		}
	}))
	defer srv.Close()
	c := NewClient(srv.URL, "key")
	ctx := context.Background()
	tokens, err := c.ListTokens(ctx, &ListOptions{Query: map[string]string{"network": "testnet"}})
	if err != nil || len(tokens.Data) != 1 || tokens.Data[0].Decimals != 7 {
		t.Fatalf("list tokens: %+v %v", tokens, err)
	}
	reg, err := c.RegisterToken(ctx, RegisterTokenRequest{Network: "testnet", Asset: "native", Decimals: 7})
	if err != nil || reg.Decimals != 7 {
		t.Fatalf("register: %+v %v", reg, err)
	}
	var ids []string
	for cb, err := range c.ListClaimableBalances(ctx, &ListOptions{Query: map[string]string{"status": "waiting"}}) {
		if err != nil {
			t.Fatalf("iter: %v", err)
		}
		ids = append(ids, cb.ID)
		if cb.ID == "c1" && (cb.MatchingExpectation == nil || cb.MatchingExpectation.Amount != "5.0000001") {
			t.Fatalf("match: %+v", cb.MatchingExpectation)
		}
	}
	if len(ids) != 2 || ids[0] != "c1" || ids[1] != "c2" {
		t.Fatalf("ids: %#v", ids)
	}
	want := []string{
		"GET /v1/tokens?network=testnet",
		"POST /v1/tokens",
		"GET /v1/claimable-balances?status=waiting",
		"GET /v1/claimable-balances?after=1&status=waiting",
	}
	if len(urls) != len(want) {
		t.Fatalf("urls: %#v", urls)
	}
	for i := range want {
		if urls[i] != want[i] {
			t.Fatalf("url %d: got %q want %q", i, urls[i], want[i])
		}
	}
}

func TestGetChartAndGainsReport(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/v1/chart" {
			_, _ = w.Write([]byte(`{"version":null,"note":null,"createdAt":null,"chart":{"cash":"assets:stellar:{network}:{account}","receivable":"assets:receivable","rules":[{"account_code":"income:x","asset":"native"}]}}`))
			return
		}
		if r.URL.String() != "/v1/reports/gains?asset=native&method=lifo" {
			t.Errorf("gains url: %s", r.URL.String())
		}
		_, _ = w.Write([]byte(`{"tenantId":"t","entityId":null,"account":null,"asset":"native","reportingAsset":"USD","method":"lifo","from":null,"to":null,"realizedGain":null,"totalProceeds":"1.5","totalCost":"0.0000001","unvaluedCredits":0,"unvaluedCreditIds":[],"unvaluedOpenings":[],"openLots":[],"disposals":[],"transfers":[]}`))
	}))
	defer srv.Close()
	c := NewClient(srv.URL, "key")
	ctx := context.Background()
	chart, err := c.GetChart(ctx)
	if err != nil {
		t.Fatalf("chart: %v", err)
	}
	if chart.Version != nil || chart.Chart.Cash != "assets:stellar:{network}:{account}" || chart.Chart.Roles["receivable"] != "assets:receivable" {
		t.Fatalf("chart: %+v", chart)
	}
	if len(chart.Chart.Rules) != 1 || chart.Chart.Rules[0].AccountCode != "income:x" || *chart.Chart.Rules[0].Asset != "native" {
		t.Fatalf("rules: %+v", chart.Chart.Rules)
	}
	back, err := json.Marshal(chart.Chart)
	if err != nil {
		t.Fatal(err)
	}
	var round ChartOfAccounts
	if err := json.Unmarshal(back, &round); err != nil || round.Roles["receivable"] != "assets:receivable" || round.Cash != chart.Chart.Cash {
		t.Fatalf("round trip: %s %v", back, err)
	}
	gains, err := c.GainsReport(ctx, &ListOptions{Query: map[string]string{"asset": "native", "method": "lifo"}})
	if err != nil {
		t.Fatalf("gains: %v", err)
	}
	if gains.RealizedGain != nil || gains.TotalProceeds == nil || *gains.TotalProceeds != "1.5" || gains.TotalCost != "0.0000001" {
		t.Fatalf("gains: %+v", gains)
	}
}

func TestCreateScheduleSendsDayCountsAsIntegers(t *testing.T) {
	var body string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		body = string(b)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"id":"s1","referencePattern":"SUB-{period}","account":"G","amount":"10","asset":"native","direction":"credit","memo":null,"payers":[],"cadence":{"type":"daily"},"startAt":"t","endAt":null,"dueAfterDays":2,"expiresAfterDays":14}`))
	}))
	defer srv.Close()
	c := NewClient(srv.URL, "key")
	got, err := c.CreateSchedule(context.Background(), CreateScheduleRequest{
		ReferencePattern: "SUB-{period}", Account: "G", Amount: "10", Cadence: json.RawMessage(`{"kind":"daily"}`), StartAt: "t",
		DueAfterDays: ptr(2), ExpiresAfterDays: ptr(14),
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if want := `{"referencePattern":"SUB-{period}","account":"G","amount":"10","cadence":{"kind":"daily"},"startAt":"t","dueAfterDays":2,"expiresAfterDays":14}`; body != want {
		t.Fatalf("body: got %s want %s", body, want)
	}
	if got.DueAfterDays != 2 || got.ExpiresAfterDays == nil || *got.ExpiresAfterDays != 14 {
		t.Fatalf("schedule: %+v", got)
	}
}
