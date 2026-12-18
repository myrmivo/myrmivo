package web

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestAssets(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.RawQuery != "" || r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" || r.Header.Get("X-Myrmivo-Challenge") != "" {
			t.Error("private data forwarded")
		}
		if r.URL.Path == "/redirect" {
			http.Redirect(w, r, "/", 302)
			return
		}
		w.Header().Set("Set-Cookie", "secret")
		w.Header().Set("Content-Type", "text/css")
		w.Write([]byte(r.URL.Path))
	}))
	defer upstream.Close()
	handler := assets(strings.TrimPrefix(upstream.URL, "http://"))
	for _, p := range []string{"/", "/assets/main.css", "/redirect"} {
		req := httptest.NewRequest("GET", p+"?private=1", nil)
		for _, key := range []string{"Authorization", "Cookie", "X-Myrmivo-Challenge"} {
			req.Header.Set(key, "private")
		}
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, req)
		if p == "/redirect" {
			if res.Code != 404 {
				t.Fatal("followed redirect")
			}
			continue
		}
		if res.Code != 200 || res.Body.String() != p || res.Header().Get("Set-Cookie") != "" || res.Header().Get("Content-Type") != "text/css" {
			t.Fatal(res)
		}
	}
}
