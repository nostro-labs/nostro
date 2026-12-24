package nostro

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestDotIDsAreRefusedBeforeAnyRequest(t *testing.T) {
	hits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hits++ }))
	defer srv.Close()
	c := &Client{BaseURL: srv.URL, APIKey: "k"}
	for _, id := range []string{"", ".", ".."} {
		if _, err := c.GetMovement(context.Background(), id); err == nil {
			t.Errorf("GetMovement(%q) did not fail", id)
		}
	}
	if hits != 0 {
		t.Fatalf("server saw %d requests", hits)
	}
	if err := checkPath(joinPath("/v1/movements", "a..b")); err != nil {
		t.Fatalf("a..b is a valid id: %v", err)
	}
}
