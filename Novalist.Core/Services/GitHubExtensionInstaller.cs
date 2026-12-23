using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace Novalist.Core.Services;

/// <summary>
/// Stable error codes returned by <see cref="GitHubExtensionInstaller"/> so the UI
/// can present clear, localized messages without parsing prose.
/// </summary>
public static class GitHubInstallErrors
{
    public const string InvalidUrl = "invalidUrl";
    public const string NoReleases = "noReleases";
    public const string NoZipAsset = "noZipAsset";
    public const string RateLimited = "rateLimited";
    public const string NetworkError = "networkError";
    public const string UntrustedHost = "untrustedHost";
    public const string InvalidPackage = "invalidPackage";
    public const string AlreadyInstalled = "alreadyInstalled";
    public const string TooLarge = "tooLarge";
}

/// <summary>
/// Thrown when installing a ZIP extension whose manifest id already exists on disk.
/// </summary>
public sealed class ExtensionAlreadyInstalledException : Exception
{
    public string ExtensionId { get; }

    public ExtensionAlreadyInstalledException(string extensionId)
        : base($"Extension '{extensionId}' is already installed.")
    {
        ExtensionId = extensionId;
    }
}

/// <summary>
/// Thrown when installing an extension from a GitHub repository URL fails with a
/// classified, user-facing error.
/// </summary>
public sealed class GitHubExtensionInstallException : Exception
{
    public string ErrorCode { get; }

    public GitHubExtensionInstallException(string errorCode, string message, Exception? inner = null)
        : base(message, inner)
    {
        ErrorCode = errorCode;
    }
}

public sealed record GitHubZipAsset(string Name, string DownloadUrl, long Size);

public sealed record GitHubLatestRelease(string TagName, string Version, GitHubZipAsset Asset);

public sealed record GitHubInstallResult(string ExtensionId, string Version, string Repo);

/// <summary>
/// Installs an extension from a public GitHub repository URL by querying the
/// unauthenticated latest-release endpoint, selecting the release ZIP asset,
/// downloading it over HTTPS from GitHub hosts only, and handing it to the
/// existing <see cref="IExtensionGalleryService"/> ZIP installer.
/// </summary>
public sealed partial class GitHubExtensionInstaller
{
    private const string GitHubApiBase = "https://api.github.com";
    private const string GenericUserAgent = "Novalist";
    public const long DefaultMaxZipBytes = 100L * 1024 * 1024;

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true
    };

    private readonly IExtensionGalleryService _gallery;
    private readonly HttpClient _http;
    private readonly string _downloadDir;
    private readonly long _maxZipBytes;

    public GitHubExtensionInstaller(
        IExtensionGalleryService gallery,
        HttpClient? http = null,
        string? downloadDir = null,
        long maxZipBytes = DefaultMaxZipBytes)
    {
        _gallery = gallery;
        _http = http ?? CreateHttpClient();
        _downloadDir = downloadDir ?? Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Novalist", "ExtensionDownloads");
        _maxZipBytes = maxZipBytes;
    }

    private static HttpClient CreateHttpClient() => new() { Timeout = TimeSpan.FromSeconds(30) };

    /// <summary>
    /// Parses a GitHub repository URL into its owner and repository name.
    /// Accepts <c>https://github.com/owner/repo</c>, optional <c>.git</c> suffix,
    /// trailing slashes, and <c>/releases...</c> sub-paths.
    /// </summary>
    public static bool TryParseRepoUrl(string? url, out string owner, out string repo)
    {
        owner = string.Empty;
        repo = string.Empty;

        if (string.IsNullOrWhiteSpace(url)
            || !Uri.TryCreate(url.Trim(), UriKind.Absolute, out var uri)
            || !string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase)
            || !IsGitHubHost(uri.Host))
        {
            return false;
        }

        var segments = uri.AbsolutePath.Split('/', StringSplitOptions.RemoveEmptyEntries);
        if (segments.Length < 2)
            return false;

        if (segments.Length > 2 && !string.Equals(segments[2], "releases", StringComparison.OrdinalIgnoreCase))
            return false;

        var rawOwner = segments[0];
        var rawRepo = segments[1].EndsWith(".git", StringComparison.OrdinalIgnoreCase)
            ? segments[1][..^4]
            : segments[1];

        if (!OwnerRegex().IsMatch(rawOwner) || !RepoRegex().IsMatch(rawRepo) || rawRepo is "." or "..")
            return false;

        owner = rawOwner;
        repo = rawRepo;
        return true;
    }

    /// <summary>
    /// Returns true only for HTTPS URLs hosted on <c>github.com</c>,
    /// <c>release-assets.githubusercontent.com</c>, or <c>objects.githubusercontent.com</c>.
    /// </summary>
    public static bool IsAllowedDownloadUrl(string? url)
    {
        if (string.IsNullOrWhiteSpace(url)
            || !Uri.TryCreate(url, UriKind.Absolute, out var uri)
            || !string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        return string.Equals(uri.Host, "github.com", StringComparison.OrdinalIgnoreCase)
            || string.Equals(uri.Host, "release-assets.githubusercontent.com", StringComparison.OrdinalIgnoreCase)
            || string.Equals(uri.Host, "objects.githubusercontent.com", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// Picks the best <c>.zip</c> release asset for an extension repository,
    /// preferring names that match the repository or reverse-DNS extension convention.
    /// Returns null when the release has no ZIP asset.
    /// </summary>
    public static GitHubZipAsset? SelectZipAsset(IReadOnlyList<GitHubZipAsset> assets, string repoName)
    {
        var zips = assets
            .Where(a => !string.IsNullOrWhiteSpace(a.Name)
                && a.Name.EndsWith(".zip", StringComparison.OrdinalIgnoreCase)
                && !string.IsNullOrWhiteSpace(a.DownloadUrl))
            .ToList();

        if (zips.Count == 0)
            return null;
        if (zips.Count == 1)
            return zips[0];

        var exact = zips.FirstOrDefault(a =>
            string.Equals(a.Name, $"{repoName}.zip", StringComparison.OrdinalIgnoreCase));
        if (exact is not null)
            return exact;

        var prefixed = zips.FirstOrDefault(a =>
            a.Name.StartsWith($"{repoName}-", StringComparison.OrdinalIgnoreCase)
            || a.Name.StartsWith($"{repoName}.", StringComparison.OrdinalIgnoreCase)
            || a.Name.StartsWith($"{repoName}_", StringComparison.OrdinalIgnoreCase));
        if (prefixed is not null)
            return prefixed;

        var dotted = zips.FirstOrDefault(a =>
            Path.GetFileNameWithoutExtension(a.Name).Contains('.') && !IsNonExtensionArchive(a.Name));
        if (dotted is not null)
            return dotted;

        return zips.FirstOrDefault(a => !IsNonExtensionArchive(a.Name)) ?? zips[0];
    }

    /// <summary>
    /// Queries <c>GET /repos/{owner}/{repo}/releases/latest</c> unauthenticated with
    /// a generic User-Agent and resolves the release's ZIP asset.
    /// </summary>
    public async Task<GitHubLatestRelease> FetchLatestReleaseAsync(
        string owner, string repo, CancellationToken ct = default)
    {
        var url = $"{GitHubApiBase}/repos/{owner}/{repo}/releases/latest";
        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.Accept.ParseAdd("application/vnd.github+json");
        request.Headers.UserAgent.ParseAdd(GenericUserAgent);

        using var response = await SendAsync(request, HttpCompletionOption.ResponseContentRead, ct);
        ThrowOnRateLimit(response);

        if (response.StatusCode == HttpStatusCode.NotFound)
        {
            throw new GitHubExtensionInstallException(
                GitHubInstallErrors.NoReleases,
                "No published releases were found for this GitHub repository.");
        }

        if (!response.IsSuccessStatusCode)
        {
            throw new GitHubExtensionInstallException(
                GitHubInstallErrors.NetworkError,
                $"GitHub returned HTTP {(int)response.StatusCode}.");
        }

        var dto = await response.Content.ReadFromJsonAsync<GitHubReleaseDto>(JsonOptions, ct);
        var assets = (dto?.Assets ?? [])
            .Select(a => new GitHubZipAsset(a.Name ?? string.Empty, a.BrowserDownloadUrl ?? string.Empty, a.Size))
            .ToList();

        var asset = SelectZipAsset(assets, repo)
            ?? throw new GitHubExtensionInstallException(
                GitHubInstallErrors.NoZipAsset,
                "The latest release does not contain a .zip extension package.");

        if (!IsAllowedDownloadUrl(asset.DownloadUrl))
        {
            throw new GitHubExtensionInstallException(
                GitHubInstallErrors.UntrustedHost,
                "The release asset URL is not hosted over HTTPS on GitHub.");
        }

        var tagName = dto?.TagName ?? string.Empty;
        var version = ExtensionGalleryService.VersionFromTag(tagName);
        return new GitHubLatestRelease(tagName, version, asset);
    }

    /// <summary>
    /// Downloads a GitHub release ZIP asset over HTTPS from allowed GitHub hosts only.
    /// </summary>
    public async Task<string> DownloadZipAsync(
        GitHubZipAsset asset, IProgress<double>? progress = null, CancellationToken ct = default)
    {
        if (!IsAllowedDownloadUrl(asset.DownloadUrl))
        {
            throw new GitHubExtensionInstallException(
                GitHubInstallErrors.UntrustedHost,
                "The release asset URL is not hosted over HTTPS on GitHub.");
        }

        if (asset.Size > _maxZipBytes)
        {
            throw new GitHubExtensionInstallException(
                GitHubInstallErrors.TooLarge,
                "The release ZIP exceeds the maximum allowed download size.");
        }

        Directory.CreateDirectory(_downloadDir);
        var filePath = Path.Combine(_downloadDir, $"github-{Guid.NewGuid():N}.zip");

        using var request = new HttpRequestMessage(HttpMethod.Get, asset.DownloadUrl);
        request.Headers.UserAgent.ParseAdd(GenericUserAgent);

        using var response = await SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
        ThrowOnRateLimit(response);

        if (response.RequestMessage?.RequestUri is { } finalUri && !IsAllowedDownloadUrl(finalUri.AbsoluteUri))
        {
            throw new GitHubExtensionInstallException(
                GitHubInstallErrors.UntrustedHost,
                "The download redirected to a host outside GitHub.");
        }

        if (!response.IsSuccessStatusCode)
        {
            throw new GitHubExtensionInstallException(
                GitHubInstallErrors.NetworkError,
                $"Failed to download the release package (HTTP {(int)response.StatusCode}).");
        }

        var contentLength = response.Content.Headers.ContentLength;
        if (contentLength > _maxZipBytes)
        {
            throw new GitHubExtensionInstallException(
                GitHubInstallErrors.TooLarge,
                "The release ZIP exceeds the maximum allowed download size.");
        }

        var totalBytes = contentLength ?? asset.Size;
        try
        {
            await using var contentStream = await response.Content.ReadAsStreamAsync(ct);
            await using var fileStream = new FileStream(filePath, FileMode.Create, FileAccess.Write, FileShare.None, 81920, true);

            var buffer = new byte[81920];
            long bytesRead = 0;
            int read;
            while ((read = await contentStream.ReadAsync(buffer, ct)) > 0)
            {
                bytesRead += read;
                if (bytesRead > _maxZipBytes)
                {
                    throw new GitHubExtensionInstallException(
                        GitHubInstallErrors.TooLarge,
                        "The release ZIP exceeds the maximum allowed download size.");
                }

                await fileStream.WriteAsync(buffer.AsMemory(0, read), ct);
                if (totalBytes > 0)
                    progress?.Report((double)bytesRead / totalBytes);
            }
        }
        catch
        {
            if (File.Exists(filePath)) File.Delete(filePath);
            throw;
        }

        progress?.Report(1.0);
        return filePath;
    }

    /// <summary>
    /// End-to-end GitHub repository install: parse URL, fetch latest release, download
    /// its ZIP asset over HTTPS, and install via <see cref="IExtensionGalleryService.InstallExtensionFromZipAsync"/>.
    /// </summary>
    public async Task<GitHubInstallResult> InstallFromRepoUrlAsync(
        string repoUrl, IProgress<double>? progress = null, CancellationToken ct = default)
    {
        if (!TryParseRepoUrl(repoUrl, out var owner, out var repo))
        {
            throw new GitHubExtensionInstallException(
                GitHubInstallErrors.InvalidUrl,
                "Enter a valid GitHub repository URL (https://github.com/owner/repo).");
        }

        var release = await FetchLatestReleaseAsync(owner, repo, ct);
        var zipPath = await DownloadZipAsync(release.Asset, progress, ct);
        try
        {
            var extensionId = await _gallery.InstallExtensionFromZipAsync(
                zipPath, $"{owner}/{repo}", release.Version, ct);
            return new GitHubInstallResult(extensionId, release.Version, $"{owner}/{repo}");
        }
        catch (ExtensionAlreadyInstalledException ex)
        {
            throw new GitHubExtensionInstallException(
                GitHubInstallErrors.AlreadyInstalled,
                ex.Message, ex);
        }
        catch (Exception ex) when (ex is InvalidDataException or InvalidOperationException or JsonException)
        {
            throw new GitHubExtensionInstallException(
                GitHubInstallErrors.InvalidPackage,
                ex.Message, ex);
        }
        finally
        {
            if (File.Exists(zipPath)) File.Delete(zipPath);
        }
    }

    private async Task<HttpResponseMessage> SendAsync(
        HttpRequestMessage request, HttpCompletionOption completionOption, CancellationToken ct)
    {
        try
        {
            return await _http.SendAsync(request, completionOption, ct);
        }
        catch (Exception ex) when (ex is HttpRequestException || (ex is TaskCanceledException && !ct.IsCancellationRequested))
        {
            throw new GitHubExtensionInstallException(
                GitHubInstallErrors.NetworkError,
                "Could not reach GitHub. Check your internet connection and try again.", ex);
        }
    }

    private static void ThrowOnRateLimit(HttpResponseMessage response)
    {
        if (response.StatusCode is HttpStatusCode.Forbidden or (HttpStatusCode)429)
        {
            var remaining = response.Headers.TryGetValues("X-RateLimit-Remaining", out var vals)
                ? vals.FirstOrDefault()
                : null;
            if (remaining == "0" || response.StatusCode == (HttpStatusCode)429)
            {
                throw new GitHubExtensionInstallException(
                    GitHubInstallErrors.RateLimited,
                    "GitHub API rate limit exceeded. Please try again later.");
            }
        }
    }

    private static bool IsGitHubHost(string host)
        => string.Equals(host, "github.com", StringComparison.OrdinalIgnoreCase)
        || string.Equals(host, "www.github.com", StringComparison.OrdinalIgnoreCase);

    private static bool IsNonExtensionArchive(string name)
        => name.Contains("source", StringComparison.OrdinalIgnoreCase)
        || name.Contains("symbols", StringComparison.OrdinalIgnoreCase)
        || name.Contains("debug", StringComparison.OrdinalIgnoreCase);

    [GeneratedRegex(@"^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$")]
    private static partial Regex OwnerRegex();

    [GeneratedRegex(@"^[A-Za-z0-9._-]+$")]
    private static partial Regex RepoRegex();

    private sealed class GitHubReleaseDto
    {
        [JsonPropertyName("tag_name")] public string? TagName { get; set; }
        [JsonPropertyName("assets")] public GitHubAssetDto[]? Assets { get; set; }
    }

    private sealed class GitHubAssetDto
    {
        [JsonPropertyName("name")] public string? Name { get; set; }
        [JsonPropertyName("browser_download_url")] public string? BrowserDownloadUrl { get; set; }
        [JsonPropertyName("size")] public long Size { get; set; }
    }
}
