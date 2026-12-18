package main

import (
	"log"
	"net/http"
	"time"
)

func main() {
	s := &http.Server{Addr: ":8080", Handler: http.FileServer(http.Dir("/public")), ReadHeaderTimeout: 5 * time.Second}
	log.Fatal(s.ListenAndServe())
}
