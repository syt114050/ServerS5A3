package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestSafeRel(t *testing.T) {
	valid := []string{"Script.pvf", "ImagePacks2/a.NPK", `ImagePacks2\a.NPK`, "DNF.exe"}
	for _, p := range valid {
		if _, err := safeRel(p); err != nil {
			t.Fatalf("valid path rejected: %s (%v)", p, err)
		}
	}
	invalid := []string{"", "/etc/passwd", `C:\Windows\win.ini`, "../Script.pvf", "a/../../b", "./"}
	for _, p := range invalid {
		if _, err := safeRel(p); err == nil {
			t.Fatalf("unsafe path accepted: %q", p)
		}
	}
}

func TestFilterFiles(t *testing.T) {
	files := []manifestFile{{Path: "DNF.exe"}, {Path: "Script.pvf"}, {Path: "ImagePacks2/a.NPK"}}
	if got := filterFiles(files, "script.pvf"); len(got) != 1 || got[0].Path != "Script.pvf" {
		t.Fatal("base name filter failed", got)
	}
	if got := filterFiles(files, "a.npk,DNF.exe"); len(got) != 2 {
		t.Fatal("multi filter failed", got)
	}
	if got := filterFiles(files, ""); len(got) != 3 {
		t.Fatal("empty filter should keep all", got)
	}
}

func TestRequireHTTPS(t *testing.T) {
	for _, u := range []string{"https://example.com/x", "http://127.0.0.1:8080/x", "http://localhost/x"} {
		if err := requireHTTPS(u); err != nil {
			t.Fatalf("rejected %s: %v", u, err)
		}
	}
	for _, u := range []string{"http://example.com/x", "ftp://example.com/x", ""} {
		if err := requireHTTPS(u); err == nil {
			t.Fatalf("accepted %q", u)
		}
	}
}

func TestReplaceFileCreatesBackup(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "Script.pvf")
	part := target + ".dnfupdate.part"
	if err := os.WriteFile(target, []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(part, []byte("new"), 0o644); err != nil {
		t.Fatal(err)
	}
	backup, err := replaceFile(target, part)
	if err != nil {
		t.Fatal(err)
	}
	if backup == "" {
		t.Fatal("backup path is empty")
	}
	if got, _ := os.ReadFile(target); string(got) != "new" {
		t.Fatalf("target not replaced: %q", got)
	}
	if got, _ := os.ReadFile(backup); string(got) != "old" {
		t.Fatalf("backup content wrong: %q", got)
	}
	if _, err := os.Stat(part); !os.IsNotExist(err) {
		t.Fatal("part file should be gone")
	}
}

func TestLocalDigest(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "a.bin")
	if err := os.WriteFile(p, []byte("abc"), 0o644); err != nil {
		t.Fatal(err)
	}
	size, sum, err := localDigest(p)
	if err != nil {
		t.Fatal(err)
	}
	if size != 3 || sum != "900150983cd24fb0d6963f7d28e17f72" {
		t.Fatalf("unexpected digest %d %s", size, sum)
	}
	if _, _, err := localDigest(filepath.Join(dir, "missing")); !os.IsNotExist(err) {
		t.Fatalf("missing file should report NotExist, got %v", err)
	}
}

func TestResolveURL(t *testing.T) {
	if got := resolveURL("https://a:8443", "/blobs/x"); got != "https://a:8443/blobs/x" {
		t.Fatal(got)
	}
	if got := resolveURL("https://a:8443/", "https://b/x"); got != "https://b/x" {
		t.Fatal(got)
	}
}
func TestPruneBackupsKeepsNewest(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "Script.pvf")
	if err := os.WriteFile(target, []byte("cur"), 0o644); err != nil {
		t.Fatal(err)
	}
	base := filepath.Join(dir, "Script.pvf.bak-20260101-00000")
	for i := 0; i < 3; i++ {
		p := base + string(rune('0'+i))
		if err := os.WriteFile(p, []byte("old"), 0o644); err != nil {
			t.Fatal(err)
		}
		stamp := time.Now().Add(time.Duration(i-3) * time.Hour)
		if err := os.Chtimes(p, stamp, stamp); err != nil {
			t.Fatal(err)
		}
	}
	pruneBackups(target, 2)
	left, _ := filepath.Glob(target + ".bak-*")
	if len(left) != 2 {
		t.Fatalf("expected 2 backups, got %d: %v", len(left), left)
	}
}
