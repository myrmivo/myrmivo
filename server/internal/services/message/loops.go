package message

import (
	"context"
	"time"

	"github.com/jmoiron/sqlx"
)

type pairLimit struct {
	messages int
	window   time.Duration
}

// Save holds the channel lock. Count each accepted message once per pair,
// across threads and directions. A retry reuses its delivery row. Only a
// verified owner addressing either peer can cut the window short.
func (limit pairLimit) blocked(ctx context.Context, tx *sqlx.Tx, channel string, author AgentID, now time.Time) (map[AgentID]bool, error) {
	blocked := make(map[AgentID]bool)
	if author == "" || limit.messages <= 0 {
		return blocked, nil
	}
	var peers []AgentID
	err := tx.SelectContext(ctx, &peers, `
 WITH recent AS (
 SELECT m.seq,m.author,d.binding_id AS recipient
 FROM messages m JOIN deliveries d ON d.message_id=m.id
 WHERE m.channel_id=$1 AND m.created_at>$2 AND d.state<>'loop_blocked'
 AND (m.author IS NULL OR m.author=$3 OR d.binding_id=$3)
 ), resets AS (
 SELECT recipient,max(seq) AS last_owner FROM recent WHERE author IS NULL GROUP BY recipient
 ), pairs AS (
 SELECT seq,CASE WHEN author=$3 THEN recipient ELSE author END AS peer FROM recent WHERE author IS NOT NULL
 )
 SELECT peer FROM pairs LEFT JOIN resets ON recipient=peer
 WHERE seq>greatest(coalesce(last_owner,0),coalesce((SELECT last_owner FROM resets WHERE recipient=$3),0))
 GROUP BY peer HAVING count(*)>=$4`, channel, now.Add(-limit.window), author, limit.messages)
	if err != nil {
		return nil, err
	}
	for _, peer := range peers {
		blocked[peer] = true
	}
	return blocked, nil
}
