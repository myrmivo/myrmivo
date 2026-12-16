package message

import (
	"context"
	"database/sql"
	"errors"
)

// ResolveThread is an owner-only operation. Like Save it serializes on the
// channel. Offer and resolution compete on the same pending delivery row.
func (s *Store) ResolveThread(ctx context.Context, root, request string) (int64, error) {
	tx, err := s.db.BeginTxx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	var channel string
	err = tx.QueryRowContext(ctx, `SELECT c.id FROM channels c JOIN messages m ON m.channel_id=c.id
 WHERE c.name='general' AND m.id=$1 AND m.thread_id IS NULL FOR UPDATE OF c`, root).Scan(&channel)
	if err != nil {
		return 0, err
	}
	var count int64
	var same bool
	err = tx.QueryRowContext(ctx, "SELECT root_id=$2,cancelled FROM thread_resolutions WHERE request_id=$1", request, root).Scan(&same, &count)
	if err == nil {
		if !same {
			return 0, ErrConflict
		}
		return count, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return 0, err
	}
	res, err := tx.ExecContext(ctx, `UPDATE deliveries d SET state='cancelled' FROM messages m
 WHERE d.message_id=m.id AND (m.id=$1 OR m.thread_id=$1) AND m.channel_id=$2
 AND d.state='pending' AND d.offered_at IS NULL AND d.expires_at>$3`, root, channel, s.now())
	if err != nil {
		return 0, err
	}
	count, err = res.RowsAffected()
	if err != nil {
		return 0, err
	}
	_, err = tx.ExecContext(ctx, "INSERT INTO thread_resolutions(request_id,root_id,cancelled) VALUES($1,$2,$3)", request, root, count)
	if err != nil {
		return 0, err
	}
	return count, tx.Commit()
}
