package message

import (
	"slices"
	"testing"
)

func TestRoute(t *testing.T) {
	history := []Message{
		{ID: "a", Author: "api", Personal: []AgentID{"db"}},
		{ID: "b", Thread: "a", Team: true},
		{ID: "c", Thread: "a", Author: "web", Personal: []AgentID{"api"}},
		{ID: "d", Author: "other"},
	}
	root := Root(history[2])
	if root != "a" || Root(history[0]) != "a" {
		t.Fatal(root)
	}
	for _, tc := range []struct {
		name string
		m    Message
		want []AgentID
	}{
		{"owner root", Message{}, nil},
		{"owner reply", Message{Thread: root}, []AgentID{"api", "db", "web"}},
		{"empty", Message{Thread: "empty"}, nil},
		{"agent root", Message{Author: "api"}, nil},
		{"agent reply", Message{Author: "api", Thread: root}, nil},
		{"self mention", Message{Author: "api", Personal: []AgentID{"api"}}, nil},
		{"self and peer", Message{Author: "api", Personal: []AgentID{"api", "db"}}, []AgentID{"db"}},
		{"explicit", Message{Thread: root, Personal: []AgentID{"db", "db"}}, []AgentID{"db"}},
		{"team", Message{Thread: root, Team: true, Author: "api"}, []AgentID{"other", "web"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := Route(tc.m, history, []AgentID{"api", "other", "web"})
			if err != nil || !slices.Equal(got, tc.want) {
				t.Fatal(got, err)
			}
		})
	}
}

func TestPartialDelivery(t *testing.T) {
	directory := map[string]AgentID{"api": "original"}
	history := []Message{{ID: "root", Author: "participant"}}
	for _, allUnknown := range []bool{false, true} {
		names := []string{"missing", "missing"}
		if !allUnknown {
			names = append(names, "api")
		}
		m := Message{Thread: "root"}
		m.Personal, m.Unknown = Resolve(names, directory)
		if !slices.Equal(m.Unknown, []string{"missing"}) || m.NoRecipients() != allUnknown {
			t.Fatal(m)
		}
		directory["missing"] = "new"
		got, err := Route(m, history, []AgentID{"participant", "new"})
		if err != nil || allUnknown && len(got) != 0 || !allUnknown && !slices.Equal(got, []AgentID{"original"}) {
			t.Fatal(got, err)
		}
		delete(directory, "missing")
	}
}
func TestMixedTeam(t *testing.T) {
	m := Message{ID: "start", Author: "api", Team: true, Personal: []AgentID{"api", "db", "offline"}}
	got, err := Route(m, nil, []AgentID{"api", "db", "web"})
	if err != nil || !slices.Equal(got, []AgentID{"db", "offline", "web"}) {
		t.Fatal(got, err)
	}
	got, err = Route(Message{Thread: m.ID}, []Message{m}, nil)
	if err != nil || !slices.Equal(got, []AgentID{"api", "db", "offline"}) {
		t.Fatal(got, err)
	}
}
