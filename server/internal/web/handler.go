package web

import (
	"io"
	"net/http"
	"net/url"
	"time"
)

// Only static resources cross the container boundary. Never relay browser
// credentials, query parameters, arbitrary upstream hosts or redirects.
func Handler() http.Handler {
	return assets("web:8080")
}

func assets(host string) http.Handler {
	client := &http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		if path == "/index.html" {
			path = "/"
		}
		u := url.URL{Scheme: "http", Host: host, Path: path}
		req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, u.String(), nil)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		resp, err := client.Do(req)
		if err != nil {
			http.Error(w, "Web unavailable", 502)
			return
		}
		defer resp.Body.Close()
		if resp.StatusCode != 200 {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", resp.Header.Get("Content-Type"))
		w.Header().Set("Cache-Control", "no-cache")
		_, _ = io.Copy(w, resp.Body)
	})
}
