using System.IO.Compression;
using System.Net;
using System.Text;
using Novalist.Core.Services;
using Novalist.Core.Tests.TestHelpers;
using Xunit;

namespace Novalist.Core.Tests.Services;

public sealed class GitHubExtensionInstallerTests : IDisposable
{
    private readonly TempDir _dir = new();
    private readonly string _extDir;
    private readonly string _dlDir;

    public GitHubExtensionInstallerTests()
    {
        _extDir = Path.Combine(_dir.Path, "Extensions");
        _dlDir = Path.Combine(_dir.Path, "Downloads");
    }

    public void Dispose() => _dir.Dispose();

    private GitHubExtensionInstaller CreateInstaller(
        Func<HttpRequestMessage, HttpResponseMessage> router,
        long maxZipBytes = GitHubExtensionInstaller.DefaultMaxZipBytes)
    {
        var http = new HttpClient(new FakeHttpMessageHandler(router));
        var gallery = new ExtensionGalleryService(http, _extDir, _dlDir);
        return new GitHubExtensionInstaller(gallery, http, _dlDir, maxZipBytes);
    }

    private static HttpResponseMessage Json(string body, HttpStatusCode code = HttpStatusCode.OK)
        => new(code) { Content = new StringContent(body, Encoding.UTF8, "application/json") };

    private static HttpResponseMessage Bytes(byte[] body, Uri? finalUri = null)
    {
        var response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(body) };
        if (finalUri is not null)
            response.RequestMessage = new HttpRequestMessage(HttpMethod.Get, finalUri);
        return response;
    }

    private static byte[] MakeZipBytes(params (string name, string content)[] entries)
    {
        using var ms = new MemoryStream();
        using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, leaveOpen: true))
        {
            foreach (var (name, content) in entries)
            {
                var entry = zip.CreateEntry(name);
                using var writer = new StreamWriter(entry.Open());
                writer.Write(content);
            }
        }
        return ms.ToArray();
    }

    private static string LatestReleaseJson(string tag, params (string name, string url, long size)[] assets)
    {
        var items = string.Join(", ", assets.Select(a =>
            $$"""{ "name": "{{a.name}}", "browser_download_url": "{{a.url}}", "size": {{a.size}} }"""));
        return $$"""{ "tag_name": "{{tag}}", "assets": [ {{items}} ] }""";
    }

    // ── URL parsing ───────────────────────────────────────────────────

    [Theory]
    [InlineData("https://github.com/octocat/my-ext", "octocat", "my-ext")]
    [InlineData("  https://github.com/octocat/my-ext/  ", "octocat", "my-ext")]
    [InlineData("https://github.com/octocat/my-ext.git", "octocat", "my-ext")]
    [InlineData("https://github.com/octocat/my-ext.git/", "octocat", "my-ext")]
    [InlineData("https://www.github.com/octocat/my.ext_1", "octocat", "my.ext_1")]
    [InlineData("https://github.com/octocat/my-ext/releases", "octocat", "my-ext")]
    [InlineData("https://github.com/octocat/my-ext/releases/latest", "octocat", "my-ext")]
    [InlineData("https://github.com/octocat/my-ext/releases/tag/v1.2.3", "octocat", "my-ext")]
    [InlineData("https://github.com/a/b?tab=readme-ov-file#top", "a", "b")]
    public void TryParseRepoUrl_AcceptsValidGitHubUrls(string url, string expectedOwner, string expectedRepo)
    {
        Assert.True(GitHubExtensionInstaller.TryParseRepoUrl(url, out var owner, out var repo));
        Assert.Equal(expectedOwner, owner);
        Assert.Equal(expectedRepo, repo);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("not a url")]
    [InlineData("http://github.com/octocat/my-ext")]
    [InlineData("https://gitlab.com/octocat/my-ext")]
    [InlineData("https://github.com.evil.com/octocat/my-ext")]
    [InlineData("https://github.com/octocat")]
    [InlineData("https://github.com/octocat/my-ext/issues")]
    [InlineData("https://github.com/octocat/.git")]
    [InlineData("https://github.com/octocat/..")]
    [InlineData("https://github.com/octocat/.")]
    [InlineData("https://github.com/-bad/my-ext")]
    [InlineData("https://github.com/octocat/bad!repo")]
    public void TryParseRepoUrl_RejectsInvalidUrls(string? url)
    {
        Assert.False(GitHubExtensionInstaller.TryParseRepoUrl(url, out var owner, out var repo));
        Assert.Equal(string.Empty, owner);
        Assert.Equal(string.Empty, repo);
    }

    // ── Download host allowlist ───────────────────────────────────────

    [Theory]
    [InlineData("https://github.com/owner/repo/releases/download/v1.0.0/ext.zip", true)]
    [InlineData("https://release-assets.githubusercontent.com/github-production-release-asset/123/ext.zip", true)]
    [InlineData("https://objects.githubusercontent.com/github-production-release-asset/ext.zip", true)]
    [InlineData("http://github.com/owner/repo/releases/download/v1.0.0/ext.zip", false)]
    [InlineData("http://release-assets.githubusercontent.com/ext.zip", false)]
    [InlineData("https://evil.example.com/ext.zip", false)]
    [InlineData("https://raw.githubusercontent.com/owner/repo/main/ext.zip", false)]
    [InlineData("", false)]
    [InlineData(null, false)]
    [InlineData("not-a-uri", false)]
    public void IsAllowedDownloadUrl_EnforcesHttpsAndGitHubHosts(string? url, bool expected)
    {
        Assert.Equal(expected, GitHubExtensionInstaller.IsAllowedDownloadUrl(url));
    }

    // ── Asset selection ───────────────────────────────────────────────

    [Fact]
    public void SelectZipAsset_ReturnsNull_WhenNoValidZipExists()
    {
        var assets = new[]
        {
            new GitHubZipAsset("checksums.txt", "https://github.com/o/r/checksums.txt", 10),
            new GitHubZipAsset("empty-url.zip", "", 10),
            new GitHubZipAsset("", "https://github.com/o/r/a.zip", 10)
        };
        Assert.Null(GitHubExtensionInstaller.SelectZipAsset(assets, "my-ext"));
    }

    [Fact]
    public void SelectZipAsset_ReturnsSingleZip()
    {
        var only = new GitHubZipAsset("anything.zip", "https://github.com/o/r/anything.zip", 10);
        Assert.Equal(only, GitHubExtensionInstaller.SelectZipAsset([only], "my-ext"));
    }

    [Fact]
    public void SelectZipAsset_PrefersExactRepoName()
    {
        var other = new GitHubZipAsset("com.example.other.zip", "https://github.com/o/r/other.zip", 10);
        var exact = new GitHubZipAsset("my-ext.zip", "https://github.com/o/r/my-ext.zip", 10);
        Assert.Equal(exact, GitHubExtensionInstaller.SelectZipAsset([other, exact], "my-ext"));
    }

    [Theory]
    [InlineData("my-ext-v1.0.0.zip")]
    [InlineData("my-ext.1.0.0.zip")]
    [InlineData("my-ext_release.zip")]
    public void SelectZipAsset_PrefersRepoPrefixedName(string preferredName)
    {
        var source = new GitHubZipAsset("source.zip", "https://github.com/o/r/source.zip", 10);
        var preferred = new GitHubZipAsset(preferredName, $"https://github.com/o/r/{preferredName}", 10);
        Assert.Equal(preferred, GitHubExtensionInstaller.SelectZipAsset([source, preferred], "my-ext"));
    }

    [Fact]
    public void SelectZipAsset_PrefersReverseDnsConvention()
    {
        var source = new GitHubZipAsset("source.code.zip", "https://github.com/o/r/source.code.zip", 10);
        var ext = new GitHubZipAsset("com.author.toolkit.zip", "https://github.com/o/r/com.author.toolkit.zip", 10);
        var plain = new GitHubZipAsset("extra.zip", "https://github.com/o/r/extra.zip", 10);
        Assert.Equal(ext, GitHubExtensionInstaller.SelectZipAsset([source, plain, ext], "repo"));
    }

    [Fact]
    public void SelectZipAsset_SkipsSymbolsAndDebugWhenOtherZipExists_AndFallsBackToFirst()
    {
        var symbols = new GitHubZipAsset("pkg-symbols.zip", "https://github.com/o/r/pkg-symbols.zip", 10);
        var debug = new GitHubZipAsset("pkg-debug.zip", "https://github.com/o/r/pkg-debug.zip", 10);
        var release = new GitHubZipAsset("release.zip", "https://github.com/o/r/release.zip", 10);

        Assert.Equal(release, GitHubExtensionInstaller.SelectZipAsset([symbols, debug, release], "repo"));
        Assert.Equal(symbols, GitHubExtensionInstaller.SelectZipAsset([symbols, debug], "repo"));
    }

    // ── FetchLatestReleaseAsync ───────────────────────────────────────

    [Fact]
    public async Task FetchLatestRelease_SendsUnauthenticatedGenericUserAgent()
    {
        HttpRequestMessage? captured = null;
        var installer = CreateInstaller(req =>
        {
            captured = req;
            return Json(LatestReleaseJson("v2.1.0",
                ("my-ext.zip", "https://github.com/owner/my-ext/releases/download/v2.1.0/my-ext.zip", 123)));
        });

        var release = await installer.FetchLatestReleaseAsync("owner", "my-ext");

        Assert.NotNull(captured);
        Assert.Equal("https://api.github.com/repos/owner/my-ext/releases/latest", captured!.RequestUri!.AbsoluteUri);
        Assert.Null(captured.Headers.Authorization);
        Assert.Equal("Novalist", captured.Headers.UserAgent.ToString());
        Assert.Equal("v2.1.0", release.TagName);
        Assert.Equal("2.1.0", release.Version);
        Assert.Equal("my-ext.zip", release.Asset.Name);
    }

    [Fact]
    public async Task FetchLatestRelease_404_ThrowsNoReleases()
    {
        var installer = CreateInstaller(_ => Json("{}", HttpStatusCode.NotFound));
        var ex = await Assert.ThrowsAsync<GitHubExtensionInstallException>(
            () => installer.FetchLatestReleaseAsync("owner", "repo"));
        Assert.Equal(GitHubInstallErrors.NoReleases, ex.ErrorCode);
    }

    [Theory]
    [InlineData(HttpStatusCode.Forbidden, "0")]
    [InlineData((HttpStatusCode)429, null)]
    public async Task FetchLatestRelease_RateLimited_ThrowsRateLimited(HttpStatusCode status, string? remaining)
    {
        var installer = CreateInstaller(_ =>
        {
            var resp = new HttpResponseMessage(status);
            if (remaining is not null)
                resp.Headers.Add("X-RateLimit-Remaining", remaining);
            return resp;
        });

        var ex = await Assert.ThrowsAsync<GitHubExtensionInstallException>(
            () => installer.FetchLatestReleaseAsync("owner", "repo"));
        Assert.Equal(GitHubInstallErrors.RateLimited, ex.ErrorCode);
    }

    [Theory]
    [InlineData(HttpStatusCode.Forbidden)]
    [InlineData(HttpStatusCode.InternalServerError)]
    public async Task FetchLatestRelease_OtherErrorStatus_ThrowsNetworkError(HttpStatusCode status)
    {
        var installer = CreateInstaller(_ => new HttpResponseMessage(status));
        var ex = await Assert.ThrowsAsync<GitHubExtensionInstallException>(
            () => installer.FetchLatestReleaseAsync("owner", "repo"));
        Assert.Equal(GitHubInstallErrors.NetworkError, ex.ErrorCode);
    }

    [Fact]
    public async Task FetchLatestRelease_NoZipAsset_ThrowsNoZipAsset()
    {
        var installer = CreateInstaller(_ => Json("""{ "tag_name": null, "assets": null }"""));
        var ex = await Assert.ThrowsAsync<GitHubExtensionInstallException>(
            () => installer.FetchLatestReleaseAsync("owner", "repo"));
        Assert.Equal(GitHubInstallErrors.NoZipAsset, ex.ErrorCode);
    }

    [Fact]
    public async Task FetchLatestRelease_UntrustedAssetHost_ThrowsUntrustedHost()
    {
        var installer = CreateInstaller(_ => Json(LatestReleaseJson("v1.0.0",
            ("ext.zip", "https://evil.example.com/ext.zip", 10))));
        var ex = await Assert.ThrowsAsync<GitHubExtensionInstallException>(
            () => installer.FetchLatestReleaseAsync("owner", "repo"));
        Assert.Equal(GitHubInstallErrors.UntrustedHost, ex.ErrorCode);
    }

    [Fact]
    public async Task FetchLatestRelease_NetworkFailureAndTimeout_ThrowNetworkError()
    {
        var netInstaller = CreateInstaller(_ => throw new HttpRequestException("offline"));
        var ex1 = await Assert.ThrowsAsync<GitHubExtensionInstallException>(
            () => netInstaller.FetchLatestReleaseAsync("owner", "repo"));
        Assert.Equal(GitHubInstallErrors.NetworkError, ex1.ErrorCode);

        var timeoutInstaller = CreateInstaller(_ => throw new TaskCanceledException("timeout"));
        var ex2 = await Assert.ThrowsAsync<GitHubExtensionInstallException>(
            () => timeoutInstaller.FetchLatestReleaseAsync("owner", "repo"));
        Assert.Equal(GitHubInstallErrors.NetworkError, ex2.ErrorCode);
    }

    [Fact]
    public async Task FetchLatestRelease_CallerCancelled_RethrowsOperationCanceled()
    {
        using var cts = new CancellationTokenSource();
        cts.Cancel();
        var installer = CreateInstaller(_ => Json("{}"));

        await Assert.ThrowsAnyAsync<OperationCanceledException>(
            () => installer.FetchLatestReleaseAsync("owner", "repo", cts.Token));
    }

    // ── DownloadZipAsync ──────────────────────────────────────────────

    [Theory]
    [InlineData("https://github.com/owner/repo/releases/download/v1.0.0/ext.zip")]
    [InlineData("https://release-assets.githubusercontent.com/github-production-release-asset/123/ext.zip")]
    [InlineData("https://objects.githubusercontent.com/github-production-release-asset/123/ext.zip")]
    public async Task DownloadZip_AllowsRedirectToEachPermittedGitHubHost(string finalUrl)
    {
        var payload = new byte[] { 1, 2, 3, 4 };
        var installer = CreateInstaller(_ => Bytes(payload, new Uri(finalUrl)));
        var asset = new GitHubZipAsset("ext.zip", "https://github.com/o/r/releases/download/v1/ext.zip", payload.Length);

        var filePath = await installer.DownloadZipAsync(asset);

        Assert.True(File.Exists(filePath));
        Assert.Equal(payload, await File.ReadAllBytesAsync(filePath));
    }

    [Fact]
    public async Task DownloadZip_RejectsUntrustedInitialOrRedirectHost()
    {
        var installer = CreateInstaller(_ => Bytes([1, 2, 3], new Uri("https://evil.example.com/file.zip")));

        var badInitial = new GitHubZipAsset("ext.zip", "http://github.com/o/r/ext.zip", 3);
        var ex1 = await Assert.ThrowsAsync<GitHubExtensionInstallException>(
            () => installer.DownloadZipAsync(badInitial));
        Assert.Equal(GitHubInstallErrors.UntrustedHost, ex1.ErrorCode);

        var redirected = new GitHubZipAsset("ext.zip", "https://github.com/o/r/ext.zip", 3);
        var ex2 = await Assert.ThrowsAsync<GitHubExtensionInstallException>(
            () => installer.DownloadZipAsync(redirected));
        Assert.Equal(GitHubInstallErrors.UntrustedHost, ex2.ErrorCode);
    }

    [Fact]
    public async Task DownloadZip_EnforcesSizeCap_OnAssetSizeContentLengthAndStream()
    {
        var installer = CreateInstaller(_ => Bytes(new byte[32], new Uri("https://release-assets.githubusercontent.com/ext.zip")), maxZipBytes: 16);

        // 1. Asset metadata exceeds cap before any HTTP request
        var tooBigMeta = new GitHubZipAsset("ext.zip", "https://github.com/o/r/ext.zip", 32);
        var ex1 = await Assert.ThrowsAsync<GitHubExtensionInstallException>(() => installer.DownloadZipAsync(tooBigMeta));
        Assert.Equal(GitHubInstallErrors.TooLarge, ex1.ErrorCode);

        // 2. Response Content-Length exceeds cap
        var liedMeta = new GitHubZipAsset("ext.zip", "https://github.com/o/r/ext.zip", 8);
        var ex2 = await Assert.ThrowsAsync<GitHubExtensionInstallException>(() => installer.DownloadZipAsync(liedMeta));
        Assert.Equal(GitHubInstallErrors.TooLarge, ex2.ErrorCode);

        // 3. Streamed bytes exceed cap when Content-Length is omitted
        var streamInstaller = CreateInstaller(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new UnknownLengthContent(new byte[32])
        }, maxZipBytes: 16);
        var ex3 = await Assert.ThrowsAsync<GitHubExtensionInstallException>(() => streamInstaller.DownloadZipAsync(liedMeta));
        Assert.Equal(GitHubInstallErrors.TooLarge, ex3.ErrorCode);
        Assert.Empty(Directory.GetFiles(_dlDir, "*.zip"));
    }

    private sealed class UnknownLengthContent(byte[] data) : HttpContent
    {
        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context)
            => stream.WriteAsync(data).AsTask();
        protected override bool TryComputeLength(out long length) { length = 0; return false; }
        protected override Task<Stream> CreateContentReadStreamAsync()
            => Task.FromResult<Stream>(new MemoryStream(data));
    }

    [Fact]
    public async Task DownloadZip_NonSuccessStatus_ThrowsNetworkError()
    {
        var installer = CreateInstaller(_ => new HttpResponseMessage(HttpStatusCode.BadGateway));
        var asset = new GitHubZipAsset("ext.zip", "https://objects.githubusercontent.com/ext.zip", 4);
        var ex = await Assert.ThrowsAsync<GitHubExtensionInstallException>(
            () => installer.DownloadZipAsync(asset));
        Assert.Equal(GitHubInstallErrors.NetworkError, ex.ErrorCode);
    }

    [Fact]
    public async Task DownloadZip_StreamError_DeletesPartialFile()
    {
        var installer = CreateInstaller(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new ThrowingContent()
        });
        var asset = new GitHubZipAsset("ext.zip", "https://objects.githubusercontent.com/ext.zip", 10);

        await Assert.ThrowsAsync<IOException>(() => installer.DownloadZipAsync(asset));
        Assert.Empty(Directory.GetFiles(_dlDir, "*.zip"));
    }

    private sealed class ThrowingContent : HttpContent
    {
        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context)
            => throw new IOException("stream broken");
        protected override bool TryComputeLength(out long length) { length = 0; return false; }
        protected override Task<Stream> CreateContentReadStreamAsync()
            => Task.FromResult<Stream>(new FailingReadStream());
    }

    private sealed class FailingReadStream : Stream
    {
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => 0;
        public override long Position { get => 0; set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => throw new IOException("read failed");
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default)
            => ValueTask.FromException<int>(new IOException("read failed"));
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }

    // ── End-to-end InstallFromRepoUrlAsync ────────────────────────────

    [Fact]
    public async Task InstallFromRepoUrl_InvalidUrl_ThrowsInvalidUrl()
    {
        var installer = CreateInstaller(_ => throw new InvalidOperationException("no network expected"));
        var ex = await Assert.ThrowsAsync<GitHubExtensionInstallException>(
            () => installer.InstallFromRepoUrlAsync("https://gitlab.com/owner/repo"));
        Assert.Equal(GitHubInstallErrors.InvalidUrl, ex.ErrorCode);
    }

    [Fact]
    public async Task InstallFromRepoUrl_ValidRelease_InstallsAndCleansUpZip()
    {
        var zipBytes = MakeZipBytes(
            ("extension.json", """{ "id": "com.example.myext", "version": "1.2.0" }"""),
            ("sub/hello.txt", "world"));

        var installer = CreateInstaller(req =>
        {
            var url = req.RequestUri!.AbsoluteUri;
            if (url.EndsWith("/releases/latest", StringComparison.Ordinal))
            {
                return Json(LatestReleaseJson("v1.2.0",
                    ("com.example.myext.zip", "https://objects.githubusercontent.com/com.example.myext.zip", zipBytes.Length)));
            }
            return Bytes(zipBytes, new Uri("https://objects.githubusercontent.com/com.example.myext.zip"));
        });

        var reported = new List<double>();
        var progress = new SyncProgress(reported.Add);

        var result = await installer.InstallFromRepoUrlAsync("https://github.com/owner/myext.git", progress);

        Assert.Equal("com.example.myext", result.ExtensionId);
        Assert.Equal("1.2.0", result.Version);
        Assert.Equal("owner/myext", result.Repo);
        Assert.True(File.Exists(Path.Combine(_extDir, "com.example.myext", "extension.json")));
        Assert.True(File.Exists(Path.Combine(_extDir, "com.example.myext", "sub", "hello.txt")));
        Assert.Empty(Directory.GetFiles(_dlDir, "*.zip"));
        Assert.Contains(1.0, reported);

        var gallery = new ExtensionGalleryService(new HttpClient(), _extDir, _dlDir);
        var meta = gallery.ReadStoreMeta("com.example.myext");
        Assert.NotNull(meta);
        Assert.False(meta!.InstalledFromGallery);
        Assert.Equal("owner/myext", meta.Repo);
        Assert.Equal("1.2.0", meta.InstalledVersion);
    }

    [Theory]
    [InlineData("corrupt")]
    [InlineData("missing-manifest")]
    [InlineData("missing-id")]
    [InlineData("zip-slip")]
    public async Task InstallFromRepoUrl_InvalidZip_ThrowsInvalidPackageAndDeletesZip(string kind)
    {
        var zipBytes = kind switch
        {
            "corrupt" => Encoding.UTF8.GetBytes("not a zip"),
            "missing-manifest" => MakeZipBytes(("readme.txt", "hi")),
            "missing-id" => MakeZipBytes(("extension.json", """{ "name": "No ID" }""")),
            "zip-slip" => MakeZipBytes(
                ("extension.json", """{ "id": "com.example.bad" }"""),
                ("../escape.txt", "boom")),
            _ => throw new ArgumentOutOfRangeException(nameof(kind))
        };

        var installer = CreateInstaller(req =>
        {
            if (req.RequestUri!.AbsoluteUri.EndsWith("/releases/latest", StringComparison.Ordinal))
            {
                return Json(LatestReleaseJson("v1.0.0",
                    ("ext.zip", "https://github.com/owner/repo/releases/download/v1.0.0/ext.zip", zipBytes.Length)));
            }
            return Bytes(zipBytes);
        });

        var ex = await Assert.ThrowsAsync<GitHubExtensionInstallException>(
            () => installer.InstallFromRepoUrlAsync("https://github.com/owner/repo"));
        Assert.Equal(GitHubInstallErrors.InvalidPackage, ex.ErrorCode);
        Assert.Empty(Directory.GetFiles(_dlDir, "*.zip"));
    }

    [Fact]
    public async Task InstallFromRepoUrl_AlreadyInstalled_RefusesOverwriteAndPreservesExisting()
    {
        var existingDir = Path.Combine(_extDir, "com.example.existing");
        Directory.CreateDirectory(existingDir);
        var existingManifest = """{ "id": "com.example.existing", "version": "1.0.0" }""";
        await File.WriteAllTextAsync(Path.Combine(existingDir, "extension.json"), existingManifest);
        await File.WriteAllTextAsync(Path.Combine(existingDir, "store-meta.json"),
            """{ "installedFromGallery": true, "repo": "official/existing", "installedVersion": "1.0.0" }""");

        var zipBytes = MakeZipBytes(
            ("extension.json", """{ "id": "com.example.existing", "version": "9.9.9" }"""));

        var installer = CreateInstaller(req =>
        {
            if (req.RequestUri!.AbsoluteUri.EndsWith("/releases/latest", StringComparison.Ordinal))
            {
                return Json(LatestReleaseJson("v9.9.9",
                    ("existing.zip", "https://github.com/other/existing/releases/download/v9.9.9/existing.zip", zipBytes.Length)));
            }
            return Bytes(zipBytes, new Uri("https://release-assets.githubusercontent.com/existing.zip"));
        });

        var ex = await Assert.ThrowsAsync<GitHubExtensionInstallException>(
            () => installer.InstallFromRepoUrlAsync("https://github.com/other/existing"));

        Assert.Equal(GitHubInstallErrors.AlreadyInstalled, ex.ErrorCode);
        var inner = Assert.IsType<ExtensionAlreadyInstalledException>(ex.InnerException);
        Assert.Equal("com.example.existing", inner.ExtensionId);
        Assert.Equal(existingManifest, await File.ReadAllTextAsync(Path.Combine(existingDir, "extension.json")));
        Assert.Empty(Directory.GetFiles(_dlDir, "*.zip"));
    }

    [Fact]
    public void DefaultConstructor_InitializesWithoutThrowing()
    {
        var gallery = new ExtensionGalleryService(new HttpClient(), _extDir, _dlDir);
        var installer = new GitHubExtensionInstaller(gallery);
        Assert.NotNull(installer);
    }

    private sealed class SyncProgress(Action<double> onReport) : IProgress<double>
    {
        public void Report(double value) => onReport(value);
    }
}
