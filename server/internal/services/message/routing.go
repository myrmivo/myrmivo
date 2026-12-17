package message

import (
	"slices"
)

type AgentID string

// Empty Author identifies the workspace owner. Only explicit personal
// mentions are stored in Personal, never expanded team recipients.
type Message struct {
	ID, Parent, Thread string
	Author             AgentID
	Personal           []AgentID
	Unknown            []string
	Team               bool
}

func Root(parent Message) string {
	if parent.Thread != "" {
		return parent.Thread
	}
	return parent.ID
}

// Route takes a snapshot from the same transaction that persists the send.
// Personal IDs must already have been resolved against the directory.
func Route(m Message, history []Message, online []AgentID) ([]AgentID, error) {
	var ids []AgentID
	switch {
	case m.Team:
		for _, id := range m.Personal {
			if id != m.Author {
				ids = append(ids, id)
			}
		}
		for _, id := range online {
			if id != m.Author {
				ids = append(ids, id)
			}
		}
	case len(m.Personal)+len(m.Unknown) > 0:
		for _, id := range m.Personal {
			if id != m.Author {
				ids = append(ids, id)
			}
		}
	case m.Author == "" && m.Thread != "":
		for _, prev := range history {
			if Root(prev) != m.Thread {
				continue
			}
			if prev.Author != "" {
				ids = append(ids, prev.Author)
			}
			ids = append(ids, prev.Personal...)
		}
	}
	slices.Sort(ids)
	return slices.Compact(ids), nil
}

// Resolve snapshots names once on creation. Retries reuse persisted results.
func Resolve(names []string, directory map[string]AgentID) (personal []AgentID, unknown []string) {
	ids := map[AgentID]bool{}
	seen := map[string]bool{}
	for _, name := range names {
		if seen[name] {
			continue
		}
		seen[name] = true
		if id, ok := directory[name]; ok {
			if !ids[id] {
				ids[id] = true
				personal = append(personal, id)
			}
		} else {
			unknown = append(unknown, name)
		}
	}
	return
}

func (m Message) NoRecipients() bool {
	return len(m.Unknown) > 0 && len(m.Personal) == 0 && !m.Team
}
