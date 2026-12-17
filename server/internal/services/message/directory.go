package message

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"unicode"
	"unicode/utf8"
)

// SetDescription is available only through the authenticated owner API.
// The address is immutable. No description can change routing or permissions.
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
