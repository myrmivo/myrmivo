package migrations

import (
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/pressly/goose/v3"
)

func TestDiagnostic(t *testing.T) {
	err := &goose.PartialError{
		Failed: &goose.MigrationResult{Source: &goose.Source{Version: 5}},
		Err:    &pgconn.PgError{Code: "42P07", Message: "private data"},
	}
	if got := Diagnostic(err); got != "database migration failed version=5 SQLSTATE=42P07 duplicate relation" {
		t.Fatalf("unexpected migration diagnostic: %s", got)
	}
}
