package permissions

import (
	"testing"

	"github.com/google/uuid"
)

func TestSpaceCapabilityFromRole(t *testing.T) {
	ownerCap, ok := SpaceCapabilityFromRole("personal", true, "")
	if !ok || !ownerCap.CanRead || !ownerCap.CanWrite || !ownerCap.CanDelete || !ownerCap.CanPurge || !ownerCap.CanShare || !ownerCap.CanManage {
		t.Fatalf("personal owner should have full capabilities: %+v", ownerCap)
	}

	if _, ok := SpaceCapabilityFromRole("personal", false, "manager"); ok {
		t.Fatal("non-owner should not get personal space access")
	}

	mgr, ok := SpaceCapabilityFromRole("shared", false, "manager")
	if !ok || !mgr.CanManage || !mgr.CanPurge || mgr.EffectiveRole != "manager" {
		t.Fatalf("shared manager capability mismatch: %+v", mgr)
	}

	ed, ok := SpaceCapabilityFromRole("shared", false, "editor")
	if !ok || !ed.CanRead || !ed.CanWrite || !ed.CanDelete || !ed.CanShare || ed.CanPurge || ed.CanManage {
		t.Fatalf("shared editor capability mismatch: %+v", ed)
	}

	vw, ok := SpaceCapabilityFromRole("shared", false, "viewer")
	if !ok || !vw.CanRead || vw.CanWrite || vw.CanDelete || vw.CanShare || vw.CanManage {
		t.Fatalf("shared viewer capability mismatch: %+v", vw)
	}

	if _, ok := SpaceCapabilityFromRole("shared", false, ""); ok {
		t.Fatal("non-member should not have shared space access")
	}
}

func TestNodeShareCapability(t *testing.T) {
	rootID := uuid.New()

	rootEditor, ok := NodeShareCapability("editor", true, rootID)
	if !ok || !rootEditor.CanRead || !rootEditor.CanWrite || rootEditor.CanDelete || rootEditor.CanPurge || rootEditor.CanShare || !rootEditor.ViaNodeShare {
		t.Fatalf("root node_share editor mismatch: %+v", rootEditor)
	}

	childEditor, ok := NodeShareCapability("editor", false, rootID)
	if !ok || !childEditor.CanRead || !childEditor.CanWrite || !childEditor.CanDelete || childEditor.CanPurge || childEditor.CanShare {
		t.Fatalf("descendant node_share editor mismatch: %+v", childEditor)
	}

	viewer, ok := NodeShareCapability("viewer", false, rootID)
	if !ok || !viewer.CanRead || viewer.CanWrite || viewer.CanDelete {
		t.Fatalf("node_share viewer mismatch: %+v", viewer)
	}
}
