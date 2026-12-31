package tokenfold

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/KurutoDenzeru/tersio/internal/config"
)

func withTokenfoldServer(t *testing.T, handler http.Handler) {
	t.Helper()
	server := httptest.NewServer(handler)
	oldAPI, oldBase := githubAPIBase, githubBase
	githubAPIBase, githubBase = server.URL, server.URL
	t.Cleanup(func() {
		githubAPIBase, githubBase = oldAPI, oldBase
		server.Close()
	})
}

func tokenfoldArchive(t *testing.T, version string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	body := []byte("#!/bin/sh\necho \"tokenfold " + version + "\"\n")
	if err := tw.WriteHeader(&tar.Header{Name: "tokenfold", Mode: 0o755, Size: int64(len(body))}); err != nil {
		t.Fatal(err)
	}
	if _, err := tw.Write(body); err != nil {
		t.Fatal(err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestLatestVersionReadsTagAndFallsBackToPin(t *testing.T) {
	withTokenfoldServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/repos/"+repo+"/releases/latest" {
			http.NotFound(w, r)
			return
		}
		fmt.Fprint(w, "{\"tag_name\":\"v9.9.9\"}")
	}))
	if got := LatestVersion(); got != "9.9.9" {
		t.Fatalf("LatestVersion() = %q, want 9.9.9", got)
	}

	withTokenfoldServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "boom", http.StatusInternalServerError)
	}))
	if got := LatestVersion(); got != Pin {
		t.Fatalf("LatestVersion() on failure = %q, want pin %q", got, Pin)
	}
	withTokenfoldServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "{\"tag_name\":\"not-a-version\"}")
	}))
	if got := LatestVersion(); got != Pin {
		t.Fatalf("LatestVersion() on bad tag = %q, want pin %q", got, Pin)
	}
}

func TestInstallBundleDownloadsVerifiesAndExtracts(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("tar extraction and shell smoke binary are POSIX-only")
	}
	asset, target := assetName()
	if asset == "" {
		t.Skipf("unsupported tokenfold platform %s/%s", runtime.GOOS, runtime.GOARCH)
	}
	t.Setenv("TERSIO_HOME", t.TempDir())
	version := "9.9.9"
	archive := tokenfoldArchive(t, version)
	sum := sha256.Sum256(archive)
	sums := hex.EncodeToString(sum[:]) + "  " + asset + "\n"
	var assetRequests, sumsRequests atomic.Int32
	withTokenfoldServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/" + repo + "/releases/latest":
			fmt.Fprintf(w, "{\"tag_name\":\"v%s\"}", version)
		case "/" + repo + "/releases/download/v" + version + "/SHA256SUMS":
			sumsRequests.Add(1)
			fmt.Fprint(w, sums)
		case "/" + repo + "/releases/download/v" + version + "/" + asset:
			assetRequests.Add(1)
			w.Write(archive)
		default:
			http.NotFound(w, r)
		}
	}))
	got, err := InstallBundle()
	if err != nil {
		t.Fatalf("InstallBundle() error = %v", err)
	}
	if got != version {
		t.Fatalf("InstallBundle() = %q, want %q", got, version)
	}
	binary := filepath.Join(config.Home(), "tokenfold", "bundles", target+"-"+version, "tokenfold")
	info, err := os.Stat(binary)
	if err != nil {
		t.Fatalf("installed binary missing: %v", err)
	}
	if info.Mode()&0o111 == 0 {
		t.Fatalf("installed binary is not executable: %v", info.Mode())
	}
	if assetRequests.Load() != 1 || sumsRequests.Load() != 1 {
		t.Fatalf("download requests = asset %d sums %d, want 1/1", assetRequests.Load(), sumsRequests.Load())
	}
	if _, err := InstallBundle(); err != nil {
		t.Fatalf("second InstallBundle() error = %v", err)
	}
	if assetRequests.Load() != 1 || sumsRequests.Load() != 1 {
		t.Fatalf("existing bundle re-downloaded: asset %d sums %d", assetRequests.Load(), sumsRequests.Load())
	}
}

func TestInstallBundleRejectsChecksumMismatch(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("tar extraction and shell smoke binary are POSIX-only")
	}
	asset, target := assetName()
	if asset == "" {
		t.Skipf("unsupported tokenfold platform %s/%s", runtime.GOOS, runtime.GOARCH)
	}
	t.Setenv("TERSIO_HOME", t.TempDir())
	version := "9.9.9"
	archive := tokenfoldArchive(t, version)
	withTokenfoldServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/" + repo + "/releases/latest":
			fmt.Fprintf(w, "{\"tag_name\":\"v%s\"}", version)
		case "/" + repo + "/releases/download/v" + version + "/SHA256SUMS":
			fmt.Fprintf(w, "%s  %s\n", strings.Repeat("0", 64), asset)
		case "/" + repo + "/releases/download/v" + version + "/" + asset:
			w.Write(archive)
		default:
			http.NotFound(w, r)
		}
	}))
	if _, err := InstallBundle(); err == nil || !strings.Contains(err.Error(), "checksum mismatch") {
		t.Fatalf("InstallBundle() error = %v, want checksum mismatch", err)
	}
	destination := filepath.Join(config.Home(), "tokenfold", "bundles", target+"-"+version)
	if _, err := os.Stat(destination); !os.IsNotExist(err) {
		t.Fatalf("checksum mismatch left a bundle at %s: %v", destination, err)
	}
}

func TestInstallBundleRejectsFailedSmokeTest(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("tar extraction and shell smoke binary are POSIX-only")
	}
	asset, target := assetName()
	if asset == "" {
		t.Skipf("unsupported tokenfold platform %s/%s", runtime.GOOS, runtime.GOARCH)
	}
	t.Setenv("TERSIO_HOME", t.TempDir())
	version := "9.9.9"
	archive := tokenfoldArchive(t, "0.0.1")
	sum := sha256.Sum256(archive)
	sums := hex.EncodeToString(sum[:]) + "  " + asset + "\n"
	withTokenfoldServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/" + repo + "/releases/latest":
			fmt.Fprintf(w, "{\"tag_name\":\"v%s\"}", version)
		case "/" + repo + "/releases/download/v" + version + "/SHA256SUMS":
			fmt.Fprint(w, sums)
		case "/" + repo + "/releases/download/v" + version + "/" + asset:
			w.Write(archive)
		default:
			http.NotFound(w, r)
		}
	}))
	if _, err := InstallBundle(); err == nil || !strings.Contains(err.Error(), "smoke test failed") {
		t.Fatalf("InstallBundle() error = %v, want smoke test failed", err)
	}
	destination := filepath.Join(config.Home(), "tokenfold", "bundles", target+"-"+version)
	if _, err := os.Stat(destination); !os.IsNotExist(err) {
		t.Fatalf("failed smoke test left a bundle at %s: %v", destination, err)
	}
}
