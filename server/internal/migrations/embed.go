package migrations

import (
	"context"
	"database/sql"
	"embed"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5/pgconn"
	"io/fs"

	"github.com/pressly/goose/v3"
)

//go:embed myrmivo/*.sql goque/*.sql
var files embed.FS

func Apply(ctx context.Context, db *sql.DB) error {
	for _, name := range []string{"goque", "myrmivo"} {
		dir, err := fs.Sub(files, name)
		if err != nil {
			return err
		}
		p, err := goose.NewProvider(goose.DialectPostgres, db, dir, goose.WithTableName(name+"_schema_version"))
		if err != nil {
			return err
		}
		if _, err = p.Up(ctx); err != nil {
			return err
		}
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, q := range []string{
		"INSERT INTO owners(local_owner) VALUES(true) ON CONFLICT DO NOTHING",
		"INSERT INTO workspaces(owner_id) SELECT id FROM owners ON CONFLICT DO NOTHING",
		"INSERT INTO channels(workspace_id,name) SELECT id,'general' FROM workspaces ON CONFLICT DO NOTHING",
	} {
		if _, err = tx.ExecContext(ctx, q); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// Diagnostic excludes SQL, credentials, and row contents from startup logs.
func Diagnostic(err error) string {
	message := "database migration failed"
	var partial *goose.PartialError
	if errors.As(err, &partial) && partial.Failed != nil && partial.Failed.Source != nil {
		message += fmt.Sprintf(" version=%d", partial.Failed.Source.Version)
		err = partial.Err
	}
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		message += " SQLSTATE=" + pg.Code
		if pg.Code == "42P07" {
			message += " duplicate relation"
		}
	}
	return message
}
