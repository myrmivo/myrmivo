package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"fmt"
	_ "github.com/jackc/pgx/v5/stdlib"
	"github.com/labstack/echo/v5"
	"github.com/myrmivo/myrmivo/server/internal/app/api/client"
	"github.com/myrmivo/myrmivo/server/internal/app/api/ui"
	"github.com/myrmivo/myrmivo/server/internal/migrations"
	"github.com/myrmivo/myrmivo/server/internal/services/message"
	"github.com/myrmivo/myrmivo/server/internal/web"
	"github.com/ruko1202/xhttp/server"
	"github.com/ruko1202/xlog"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	db, err := sql.Open("pgx", "")
	if err != nil {
		xlog.Errorf(ctx, "database configuration failed")
		os.Exit(1)
	}
	defer db.Close()
	if err = migrations.Apply(ctx, db); err != nil {
		fmt.Fprintln(os.Stderr, migrations.Diagnostic(err))
		os.Exit(1)
	}
	s := server.New(server.Config{Name: "myrmivo", Host: "0.0.0.0", Port: 8080})
	e := s.Echo()
	store, err := message.New(db)
	if err != nil {
		xlog.Errorf(ctx, "storage initialization failed")
		os.Exit(1)
	}
	stop, err := store.Run(ctx)
	if err != nil {
		xlog.Errorf(ctx, "processor initialization failed")
		os.Exit(1)
	}
	defer stop()
	notify := ui.Register(ctx, e, db, store, os.Getenv("MYRMIVO_OWNER_TOKEN"))
	token := os.Getenv("MYRMIVO_CONNECTOR_TOKEN")
	client.Register(e, db, store, token, notify)
	e.GET("/ready", func(c *echo.Context) error {
		probe, stop := context.WithTimeout(c.Request().Context(), time.Second)
		defer stop()
		if db.PingContext(probe) != nil {
			return c.NoContent(503)
		}
		if nonce := c.Request().Header.Get("X-Myrmivo-Challenge"); len(nonce) == 36 && len(token) >= 32 {
			mac := hmac.New(sha256.New, []byte(token))
			mac.Write([]byte("myrmivo-ready:" + nonce))
			c.Response().Header().Set("X-Myrmivo-Proof", hex.EncodeToString(mac.Sum(nil)))
		}
		return c.NoContent(204)
	})
	e.GET("/*", echo.WrapHandler(web.Handler()))
	if err = s.Start(ctx); err != nil {
		xlog.Errorf(ctx, "server startup failed")
		os.Exit(1)
	}
}
