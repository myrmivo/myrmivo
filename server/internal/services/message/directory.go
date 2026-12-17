package message

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"github.com/jmoiron/sqlx"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

// SetDescription is available only through the authenticated owner API.
// No description can change routing or permissions.
func (s *Store) SetDescription(ctx context.Context, name string, value *string) error {
	if value != nil {
		text := strings.TrimSpace(*value)
		if utf8.RuneCountInString(text) > 240 || strings.IndexFunc(text, unicode.IsControl) >= 0 {
			return errors.New("invalid description")
		}
		value = &text
	}
	result, err := s.db.ExecContext(ctx, "UPDATE bindings SET owner_description=$2 WHERE name=$1", strings.TrimPrefix(name, "@"), value)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return sql.ErrNoRows
	}
	return nil
}

var ErrAddress = errors.New("address unavailable")
var addressPattern = regexp.MustCompile("^[a-z0-9]+(-[a-z0-9]+)*$")

// Called under the same directory lock as registration. Retired addresses
// remain reserved for the original binding, including after a restart.
func rename(ctx context.Context, tx *sqlx.Tx, id AgentID, old, next string) error {
	if old == next {
		return nil
	}
	var taken bool
	err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM bindings WHERE name=$1 AND id<>$2 UNION ALL SELECT 1 FROM address_history WHERE name=$1 AND binding_id<>$2)`, next, id).Scan(&taken)
	if err != nil {
		return err
	}
	if taken {
		return ErrAddress
	}
	if _, err = tx.ExecContext(ctx, "INSERT INTO address_history VALUES($1,$2) ON CONFLICT DO NOTHING", old, id); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, "UPDATE bindings SET name=$1 WHERE id=$2", next, id)
	return err
}
func (s *Store) EditAgent(ctx context.Context, old, next string, title *string) error {
	next = strings.TrimPrefix(strings.TrimSpace(next), "@")
	if !addressPattern.MatchString(next) || len(next) > 100 || next == "team" || next == "owner" || next == "you" {
		return errors.New("invalid address")
	}
	if title != nil {
		v := strings.TrimSpace(*title)
		if v == "" || utf8.RuneCountInString(v) > 512 || strings.IndexFunc(v, unicode.IsControl) >= 0 {
			return errors.New("invalid title")
		}
		title = &v
	}
	tx, err := s.db.BeginTxx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, "LOCK TABLE bindings IN SHARE ROW EXCLUSIVE MODE"); err != nil {
		return err
	}
	var id AgentID
	if err = tx.QueryRowContext(ctx, "SELECT id FROM bindings WHERE name=$1", old).Scan(&id); err != nil {
		return err
	}
	if err = rename(ctx, tx, id, old, next); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, "UPDATE bindings SET owner_title=$2,custom_name=custom_name OR $3 WHERE id=$1", id, title, old != next); err != nil {
		return err
	}
	return tx.Commit()
}

// ClaimIdentity lets the authenticated agent choose only its own task suffix.
// The client family and project come from registration, never from tool input.
func (s *Store) ClaimIdentity(ctx context.Context, id AgentID, slug string) (string, error) {
	if !taskPattern.MatchString(slug) {
		return "", errors.New("invalid task slug")
	}
	tx, err := s.db.BeginTxx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, "LOCK TABLE bindings IN SHARE ROW EXCLUSIVE MODE"); err != nil {
		return "", err
	}
	var old, family, project string
	var fixed bool
	if err = tx.QueryRowContext(ctx, "SELECT name,family,project_slug,custom_name FROM bindings WHERE id=$1 AND online_until>now()", id).Scan(&old, &family, &project, &fixed); err != nil {
		return "", err
	}
	if fixed {
		return old, nil
	}
	base := family + "-"
	if project != "" {
		base += project + "-"
	}
	base += slug
	for i := 1; i <= 100; i++ {
		next := base
		if i > 1 {
			next += fmt.Sprintf("-%d", i)
		}
		err = rename(ctx, tx, id, old, next)
		if errors.Is(err, ErrAddress) {
			continue
		}
		if err != nil {
			return "", err
		}
		if _, err = tx.ExecContext(ctx, "UPDATE bindings SET custom_name=true WHERE id=$1", id); err != nil {
			return "", err
		}
		return next, tx.Commit()
	}
	return "", ErrAddress
}

var taskPattern = regexp.MustCompile("^[a-z][a-z0-9]{0,19}(-[a-z][a-z0-9]{0,19})?$")
